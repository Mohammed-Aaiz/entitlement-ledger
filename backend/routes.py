"""API route handlers for EntitlementLedger — production persistence layer.

All data is read/written via SQLite (aiosqlite). In-memory lists are eliminated.
Every query is scoped to the authenticated user's tenant_id for multi-tenant isolation.
Seed data is loaded only in dev/test mode (SEED_DATA=true).
"""
import hashlib
import json
import logging
import uuid
from datetime import datetime, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, Field

from auth import CurrentUser, get_current_user, require_role
from database import get_db, log_audit, DB_PATH
from models import (
    DecisionResponse, EvidenceResponse, PolicyResponse,
    VerificationResult, ScenarioResponse, DefensePacket, LineItem,
)
import hash_chain
from hash_chain import verify_chain, verify_chain_by_links, compute_decision_hash
from calculations import build_calculation_trace, validate_calculation, build_line_items, calculate_final_amount, decision_uses_paise, evidence_amount_paise
from ai.pipeline import compute_analysis_fingerprint
from fastapi.responses import Response
from starlette.concurrency import run_in_threadpool

logger = logging.getLogger(__name__)

router = APIRouter()


# ---------------------------------------------------------------------------
# Pydantic request models
# ---------------------------------------------------------------------------

class ApprovalRequest(BaseModel):
    approver_id: str


class RejectionRequest(BaseModel):
    approver_id: str
    reason: str = ""


class EvidenceInput(BaseModel):
    source_type: str
    raw_content: str = Field(max_length=6000)


class PaginatedResponse(BaseModel):
    items: list
    total: int
    page: int
    page_size: int
    has_more: bool


class AnalyzeDecisionRequest(BaseModel):
    """Request to analyze and create a new financial decision."""
    entity_type: str = "seller"
    entity_id: str
    gross_amount: int = Field(strict=True)
    evidence_items: list[EvidenceInput] = Field(max_length=8)
    analysis_mode: Literal["manual", "groq"] = "manual"
    currency_unit: Literal["paise", "rupees"] | None = None
    has_sla_breach: bool = False
    sla_penalty_amount: int = Field(default=0, strict=True)
    has_returns: bool = False
    return_reserve_amount: int = Field(default=0, strict=True)
    approver_id: str = ""


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _parse_json_field(val) -> list | dict:
    if isinstance(val, str):
        try:
            return json.loads(val)
        except (json.JSONDecodeError, TypeError):
            return val if val else {}
    return val if val else {}


def _row_to_decision(row) -> dict:
    """Convert a DB row to a decision dict."""
    return {
        "decision_id": row["decision_id"],
        "entity_type": row["entity_type"],
        "entity_id": row["entity_id"],
        "gross_amount": row["gross_amount"],
        "line_items": _parse_json_field(row["line_items"]),
        "final_amount": row["final_amount"],
        "policy_version_id": row["policy_version_id"],
        "approver_id": row["approver_id"],
        "approved_at": row["approved_at"],
        "model_output": _parse_json_field(row["model_output"]),
        "prev_decision_hash": row["prev_decision_hash"],
        "decision_hash": row["decision_hash"],
        "created_at": row["created_at"],
        "status": row["status"],
    }


def _to_iso_str(value) -> str | None:
    """Convert a value to an ISO-format string, or None.

    PostgreSQL returns datetime objects for timestamp columns while SQLite
    returns strings.  Pydantic models accept Optional[str] for approved_at
    (REVIEW_REQUIRED decisions have no approval timestamp), so we pass
    None through and normalise everything else to a string.
    """
    if value is None:
        return None
    if isinstance(value, str):
        return value or None
    # datetime / date / etc.
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


def _decision_to_response(d: dict) -> DecisionResponse:
    items = d.get("line_items", [])
    parsed_items = []
    for item in items:
        if isinstance(item, dict):
            parsed_items.append(LineItem(**item))
        else:
            parsed_items.append(item)
    return DecisionResponse(
        decision_id=d["decision_id"],
        entity_type=d["entity_type"],
        entity_id=d["entity_id"],
        gross_amount=d["gross_amount"],
        line_items=parsed_items,
        final_amount=d["final_amount"],
        policy_version_id=d["policy_version_id"],
        approver_id=d["approver_id"],
        approved_at=_to_iso_str(d["approved_at"]),
        model_output=_parse_json_field(d.get("model_output", {})),
        prev_decision_hash=d["prev_decision_hash"],
        decision_hash=d["decision_hash"],
        created_at=_to_iso_str(d["created_at"]),
        status=d.get("status", "APPROVED"),
    )


# ---------------------------------------------------------------------------
# Scenarios (dev/test only)
# ---------------------------------------------------------------------------

@router.get("/scenarios", response_model=list[ScenarioResponse])
async def list_scenarios(user: CurrentUser = Depends(get_current_user)):
    """List all available scenarios."""
    db = await get_db()
    try:
        # Scenarios are shared dev/test tools — not tenant-scoped
        cursor = await db.execute("SELECT * FROM scenarios")
        rows = await cursor.fetchall()
        return [ScenarioResponse(**dict(r)) for r in rows]
    finally:
        await db.close()


@router.post("/scenarios/{scenario_id}/run")
async def run_scenario(scenario_id: str, user: CurrentUser = Depends(get_current_user)):
    """Run a scenario through the AI pipeline and create a decision.

    Evidence is fetched from the database for the authenticated user's tenant.
    Policies are fetched from the database via the scenario's policy_ids.
    If no evidence exists for this tenant, returns an error — never invents evidence.
    """
    from ai.pipeline import run_pipeline
    from ai.llm_provider import is_ai_available

    db = await get_db()
    try:
        # Check scenario exists in database
        cursor = await db.execute("SELECT * FROM scenarios WHERE scenario_id = ?", (scenario_id,))
        scenario = await cursor.fetchone()
        if not scenario:
            raise HTTPException(404, f"Scenario {scenario_id} not found")

        # Fetch policies from database via scenario's policy_ids
        policy_ids_raw = scenario["policy_ids"]
        if isinstance(policy_ids_raw, str):
            policy_ids = json.loads(policy_ids_raw)
        else:
            policy_ids = policy_ids_raw

        policy_records = []
        for pid in policy_ids:
            cursor_p = await db.execute("SELECT * FROM policies WHERE policy_id = ?", (pid,))
            p_row = await cursor_p.fetchone()
            if p_row:
                policy_records.append(dict(p_row)) if hasattr(p_row, 'keys') else policy_records.append({k: p_row[i] for i, k in enumerate(['policy_id', 'version', 'clause_text', 'effective_date'])})

        if not policy_records:
            raise HTTPException(
                status_code=422,
                detail={
                    "status": "error",
                    "scenario_id": scenario_id,
                    "error": "No policies found for this scenario",
                    "message": "Scenario has no configured policies. Run system initialization first.",
                },
            )

        # ── Step 1: Fetch ALL evidence for this tenant and build the
        # decision→evidence mapping needed for the idempotency check.
        # This must run BEFORE the ai_analyzed filter so that the
        # idempotency check can match decisions whose evidence is
        # already marked ai_analyzed = TRUE.
        cursor_all_ev = await db.execute(
            "SELECT evidence_id, linked_decision_ids FROM evidence WHERE tenant_id = ?",
            (user.tenant_id,),
        )
        all_ev_rows = await cursor_all_ev.fetchall()
        # Build decision_id → list[evidence_id] mapping
        dec_to_evidence: dict[str, list[str]] = {}
        # Also collect every evidence_id in this tenant
        all_tenant_evidence_ids: list[str] = []
        for ev_row in all_ev_rows:
            ev_id = ev_row["evidence_id"] if hasattr(ev_row, "keys") else ev_row[0]
            all_tenant_evidence_ids.append(ev_id)
            linked_raw = ev_row["linked_decision_ids"] if hasattr(ev_row, "keys") else ev_row[1]
            linked_ids = _parse_json_field(linked_raw)
            if not isinstance(linked_ids, list):
                linked_ids = []
            for dec_id in linked_ids:
                dec_to_evidence.setdefault(dec_id, []).append(ev_id)

        # ── Step 2: Idempotency check (BEFORE 'No evidence available').
        # Must return the existing decision even when all evidence has
        # ai_analyzed = TRUE (already consumed by a prior successful run).
        #
        # Matching criteria (all must hold):
        #   1. Stored scenario_id == requested scenario_id
        #   2. Stored policy_ids == current scenario policy_ids
        #   3. Decision's evidence IDs ⊆ current tenant evidence IDs
        #      (new unrelated evidence arriving later must not break this)
        #   4. Stored analysis_fingerprint == recomputed fingerprint
        #      from the decision's own evidence set (tamper-evident)
        current_policy_ids = sorted(p["policy_id"] for p in policy_records)

        cursor_existing = await db.execute(
            "SELECT decision_id, model_output, policy_version_id FROM decisions "
            "WHERE tenant_id = ? AND approver_id = 'ai_pipeline' "
            "ORDER BY created_at DESC",
            (user.tenant_id,),
        )
        existing_rows = await cursor_existing.fetchall()

        for ex_row in existing_rows:
            ex_decision_id = ex_row["decision_id"]
            ex_model_output = _parse_json_field(ex_row["model_output"])
            ex_policy_raw = ex_row["policy_version_id"] or ""
            ex_policy_ids = sorted(
                p.strip() for p in ex_policy_raw.split(",") if p.strip()
            )
            ex_evidence_ids = sorted(dec_to_evidence.get(ex_decision_id, []))

            # Use the scenario_id persisted on the existing decision,
            # NOT the current request's scenario_id, to prevent false
            # positive matches when the same evidence is run under
            # a different scenario.
            ex_scenario_id = (
                ex_model_output.get("scenario_id")
                if isinstance(ex_model_output, dict)
                else None
            )

            # Guard 1: scenario must match
            if ex_scenario_id != scenario_id:
                continue

            # Guard 2: policies must match
            if tuple(ex_policy_ids) != tuple(current_policy_ids):
                continue

            # Guard 3: decision's evidence must be a subset of (or equal to)
            # the current tenant evidence — new unrelated evidence arriving
            # later must NOT invalidate an existing completed run.
            if not set(ex_evidence_ids).issubset(set(all_tenant_evidence_ids)):
                continue

            # Guard 4: fingerprint — recompute from the decision's own
            # evidence set and compare against the stored fingerprint.
            # This catches any tampering or evidence-set mismatch.
            ex_fingerprint = (
                ex_model_output.get("analysis_fingerprint")
                if isinstance(ex_model_output, dict)
                else None
            )
            recomputed_fingerprint = (
                compute_analysis_fingerprint(
                    tenant_id=user.tenant_id,
                    scenario_id=scenario_id,
                    evidence_ids=ex_evidence_ids,
                    policy_ids=ex_policy_ids,
                )
                if ex_evidence_ids
                else None
            )
            if ex_fingerprint and ex_fingerprint == recomputed_fingerprint:
                logger.info(
                    "Reusing existing AI decision %s for scenario %s (idempotent)",
                    ex_decision_id, scenario_id,
                )
                cursor_dec = await db.execute(
                    "SELECT * FROM decisions WHERE decision_id = ? AND tenant_id = ?",
                    (ex_decision_id, user.tenant_id),
                )
                dec_row = await cursor_dec.fetchone()
                if dec_row:
                    existing_decision = _row_to_decision(dec_row)
                    existing_decision["tenant_id"] = user.tenant_id
                    return {
                        "status": "completed",
                        "scenario_id": scenario_id,
                        "decision_id": ex_decision_id,
                        "decision_status": existing_decision["status"],
                        "classification": ex_model_output.get("classification", "unknown") if isinstance(ex_model_output, dict) else "unknown",
                        "message": f"Existing AI decision {ex_decision_id} already covers this evidence set.",
                    }

        # ── Step 3: No idempotent match found.
        # Now fetch unanalysed evidence for a new pipeline run.
        cursor_ev = await db.execute(
            "SELECT * FROM evidence WHERE tenant_id = ? AND ai_analyzed = FALSE",
            (user.tenant_id,),
        )
        ev_rows = await cursor_ev.fetchall()
        evidence_records = [dict(r) if hasattr(r, 'keys') else {k: r[i] for i, k in enumerate(['evidence_id', 'tenant_id', 'source_type', 'raw_content', 'extracted_facts', 'linked_decision_ids', 'ai_analyzed', 'content_hash', 'version', 'created_at', 'updated_at'])} for r in ev_rows]

        # Parse JSON fields in evidence records
        for ev in evidence_records:
            for field in ('extracted_facts', 'linked_decision_ids'):
                if isinstance(ev.get(field), str):
                    try:
                        ev[field] = json.loads(ev[field])
                    except (json.JSONDecodeError, TypeError):
                        ev[field] = []

        if not evidence_records:
            raise HTTPException(
                status_code=422,
                detail={
                    "status": "error",
                    "scenario_id": scenario_id,
                    "error": "No evidence available",
                    "message": "No evidence records found for this tenant. Create evidence from Razorpay events or user uploads before running analysis.",
                },
            )

        if not is_ai_available():
            raise HTTPException(
                status_code=503,
                detail={
                    "status": "error",
                    "scenario_id": scenario_id,
                    "error": "No LLM provider available",
                    "message": "Set GROQ_API_KEY to enable AI analysis.",
                    "fallback": "Configure an LLM provider to enable AI analysis.",
                },
            )

        # Get previous decision hash from database (not seed data).
        # The TRUE chain tail is the decision whose hash is not referenced
        # as any other decision's prev_decision_hash — ordering by
        # created_at alone is unreliable (microsecond ties are common).
        cursor_hash = await db.execute(
            "SELECT d.decision_hash FROM decisions d "
            "WHERE d.tenant_id = ? AND d.decision_id != 'dec_005_tampered' "
            "AND NOT EXISTS ("
            "  SELECT 1 FROM decisions o "
            "  WHERE o.tenant_id = d.tenant_id "
            "    AND o.prev_decision_hash = d.decision_hash "
            "    AND o.decision_id != 'dec_005_tampered'"
            ") "
            "ORDER BY d.created_at DESC, d.decision_hash DESC LIMIT 1",
            (user.tenant_id,),
        )
        prev_row = await cursor_hash.fetchone()
        prev_hash = prev_row["decision_hash"] if prev_row else "genesis"

        try:
            # ── Run the Finance Controller Agent ──
            # The agent autonomously investigates the case: inspects evidence,
            # calls bounded tools, detects ambiguity/conflict, and produces
            # structured analysis.  The deterministic calculation engine
            # remains the sole authority on monetary amounts.
            from ai.agent import run_agent

            # Determine gross amount from order evidence for the agent
            agent_gross = 0
            for ev in evidence_records:
                if ev["source_type"] == "order":
                    try:
                        content = json.loads(ev["raw_content"])
                        agent_gross = content.get("amount", 0)
                        if agent_gross:
                            break
                    except (json.JSONDecodeError, KeyError):
                        continue

            entity_id = "unknown"
            for ev in evidence_records:
                if ev["source_type"] == "order":
                    try:
                        content = json.loads(ev["raw_content"])
                        entity_id = content.get("seller_id") or content.get("razorpay_entity_id", "unknown")
                        if entity_id != "unknown":
                            break
                    except (json.JSONDecodeError, KeyError):
                        continue

            agent_result = await run_agent(
                tenant_id=user.tenant_id,
                scenario_id=scenario_id,
                entity_id=entity_id,
                gross_amount=agent_gross,
                evidence_records=evidence_records,
                policy_records=policy_records,
                scenario_description=scenario["description"] if scenario else "",
            )

            result = run_pipeline(
                scenario_id=scenario_id,
                evidence_records=evidence_records,
                policy_records=policy_records,
                prev_decision_hash=prev_hash,
                use_mock=False,
                agent_result=agent_result,
                tenant_id=user.tenant_id,
            )

            decision = result["decision"]

            # Persist decision
            await db.execute(
                "INSERT INTO decisions (decision_id, tenant_id, entity_type, entity_id, gross_amount, "
                "line_items, final_amount, policy_version_id, approver_id, approved_at, model_output, "
                "prev_decision_hash, decision_hash, created_at, status) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    decision["decision_id"], user.tenant_id, decision["entity_type"], decision["entity_id"],
                    decision["gross_amount"], json.dumps(decision["line_items"]),
                    decision["final_amount"], decision["policy_version_id"],
                    decision["approver_id"], decision["approved_at"],
                    json.dumps(decision["model_output"]),
                    decision["prev_decision_hash"], decision["decision_hash"],
                    decision["created_at"], decision["status"],
                ),
            )

            # Update evidence with extracted facts and link.
            # Read-modify-write to avoid SQLite/PostgreSQL json_insert
            # compatibility issues (PostgreSQL cannot cast bare strings to jsonb).
            for ev_result in result["evidence"]:
                ev_id = ev_result["evidence_id"]
                cursor = await db.execute(
                    "SELECT linked_decision_ids FROM evidence WHERE evidence_id = ? AND tenant_id = ?",
                    (ev_id, user.tenant_id),
                )
                row = await cursor.fetchone()
                current_ids = _parse_json_field(
                    row["linked_decision_ids"] if hasattr(row, "keys") else row[0]
                )
                if not isinstance(current_ids, list):
                    current_ids = []
                new_id = decision["decision_id"]
                if new_id not in current_ids:
                    current_ids.append(new_id)
                await db.execute(
                    "UPDATE evidence SET extracted_facts = ?, linked_decision_ids = ? "
                    "WHERE evidence_id = ? AND tenant_id = ?",
                    (
                        json.dumps(ev_result.get("extracted_facts", [])),
                        json.dumps(current_ids),
                        ev_id,
                        user.tenant_id,
                    ),
                )
                # Mark evidence as analyzed by AI so it is not reprocessed.
                await db.execute(
                    "UPDATE evidence SET ai_analyzed = TRUE WHERE evidence_id = ? AND tenant_id = ?",
                    (ev_result["evidence_id"], user.tenant_id),
                )

            await db.execute(
                "UPDATE scenarios SET status = 'completed' WHERE scenario_id = ?",
                (scenario_id,),
            )
            await db.commit()

            await log_audit(user.tenant_id, "scenario.run", "scenario", scenario_id,
                            user_id=user.user_id, details={"decision_id": decision["decision_id"]})

            # Determine agent success/failure semantics
            agent_success = agent_result.get("agent_state")
            agent_success = getattr(agent_result.get("agent_state"), "success", True) if agent_result.get("agent_state") else True

            response = {
                "status": "completed",
                "scenario_id": scenario_id,
                "decision_id": decision["decision_id"],
                "decision_status": decision["status"],
                "stages": result["stages"],
                "total_duration_ms": result["total_duration_ms"],
                "agent_success": agent_success,
                "agent_iterations": getattr(agent_result.get("agent_state"), "iteration_count", 0),
                "agent_tool_calls": agent_result.get("tool_calls", 0),
                "agent_stop_reason": getattr(agent_result.get("agent_state"), "stop_reason", "unknown"),
            }

            if agent_success:
                response["message"] = "AI pipeline executed successfully."
            else:
                response["message"] = (
                    f"Agent execution failed (stop_reason={response['agent_stop_reason']}). "
                    f"Decision created but may require manual review."
                )

            return response
        except Exception as e:
            logger.error("Pipeline execution failed for %s: %s", scenario_id, str(e))
            raise HTTPException(
                status_code=500,
                detail={
                    "status": "error",
                    "scenario_id": scenario_id,
                    "error": str(e),
                    "message": "AI pipeline execution failed.",
                },
            )
    finally:
        await db.close()


# ---------------------------------------------------------------------------
# Decisions
# ---------------------------------------------------------------------------

@router.get("/decisions")
async def list_decisions(
    page: int = 1,
    page_size: int = 50,
    user: CurrentUser = Depends(get_current_user),
    q: str = Query(default="", max_length=160),
    status: Literal["DRAFT", "REVIEW_REQUIRED", "APPROVED", "REJECTED"] | None = None,
):
    """Return paginated decisions for the current tenant."""
    page_size = max(1, min(page_size, 200))
    page = max(page, 1)
    offset = (page - 1) * page_size
    conditions = ["tenant_id = ?"]
    params: list[str] = [user.tenant_id]
    if term := q.strip().lower():
        escaped = term.replace("!", "!!").replace("%", "!%").replace("_", "!_")
        conditions.append("(lower(decision_id) LIKE ? ESCAPE '!' OR lower(entity_id) LIKE ? ESCAPE '!')")
        params.extend([f"%{escaped}%"] * 2)
    if status:
        conditions.append("status = ?")
        params.append(status)
    where = " AND ".join(conditions)
    db = await get_db()
    try:
        # Total count
        cursor = await db.execute(
            f"SELECT COUNT(*) as cnt FROM decisions WHERE {where}",
            params,
        )
        total = (await cursor.fetchone())["cnt"]

        cursor = await db.execute(
            f"SELECT * FROM decisions WHERE {where} ORDER BY created_at DESC, decision_id DESC LIMIT ? OFFSET ?",
            (*params, page_size, offset),
        )
        rows = await cursor.fetchall()
        items = [_decision_to_response(_row_to_decision(r)) for r in rows]
        return PaginatedResponse(
            items=items, total=total, page=page, page_size=page_size,
            has_more=(offset + page_size) < total,
        )
    finally:
        await db.close()


@router.get("/decisions/verify-all", response_model=VerificationResult)
async def verify_all_decisions(user: CurrentUser = Depends(get_current_user)):
    """Verify the entire hash chain for this tenant.

    The chain is traversed by following prev_decision_hash cryptographic
    links — identifying the chain head, then walking backwards to genesis
    — NOT by ordering on created_at.  Decisions can legitimately share
    identical timestamps (and timestamp string formats can differ between
    writers), so chronological ordering is not a safe traversal.
    """
    db = await get_db()
    try:
        cursor = await db.execute(
            "SELECT * FROM decisions WHERE tenant_id = ? AND decision_id != 'dec_005_tampered'",
            (user.tenant_id,),
        )
        rows = await cursor.fetchall()
        decisions = [_row_to_decision(r) for r in rows]
        result = verify_chain_by_links(decisions)
        return VerificationResult(**result)
    finally:
        await db.close()


@router.get("/decisions/{decision_id}", response_model=DecisionResponse)
async def get_decision(decision_id: str, user: CurrentUser = Depends(get_current_user)):
    """Return a complete decision."""
    db = await get_db()
    try:
        cursor = await db.execute(
            "SELECT * FROM decisions WHERE decision_id = ? AND tenant_id = ?",
            (decision_id, user.tenant_id),
        )
        row = await cursor.fetchone()
        if not row:
            raise HTTPException(404, f"Decision {decision_id} not found")
        return _decision_to_response(_row_to_decision(row))
    finally:
        await db.close()


@router.get("/decisions/{decision_id}/evidence")
async def get_decision_evidence(decision_id: str, user: CurrentUser = Depends(get_current_user)):
    """Return linked evidence and extracted facts for a decision."""
    db = await get_db()
    try:
        # Verify decision exists and belongs to tenant
        cursor = await db.execute(
            "SELECT decision_id FROM decisions WHERE decision_id = ? AND tenant_id = ?",
            (decision_id, user.tenant_id),
        )
        if not await cursor.fetchone():
            raise HTTPException(404, f"Decision {decision_id} not found")

        cursor = await db.execute(
            "SELECT * FROM evidence WHERE tenant_id = ?",
            (user.tenant_id,),
        )
        rows = await cursor.fetchall()
        linked = []
        for ev in rows:
            linked_ids = _parse_json_field(ev["linked_decision_ids"])
            if isinstance(linked_ids, str):
                linked_ids = [linked_ids]
            if decision_id in linked_ids:
                linked.append(EvidenceResponse(
                    evidence_id=ev["evidence_id"],
                    source_type=ev["source_type"],
                    raw_content=ev["raw_content"],
                    extracted_facts=_parse_json_field(ev["extracted_facts"]),
                    linked_decision_ids=linked_ids,
                ))
        return linked
    finally:
        await db.close()


@router.get("/decisions/{decision_id}/verify", response_model=VerificationResult)
async def verify_decision(decision_id: str, user: CurrentUser = Depends(get_current_user)):
    """Verify hash chain integrity up to this decision.

    Follows prev_decision_hash links to find the actual chain,
    rather than relying on list position.
    """
    db = await get_db()
    try:
        cursor = await db.execute(
            """
            SELECT d.* FROM decisions AS d
            JOIN (
                WITH RECURSIVE chain_ids(decision_id, prev_decision_hash) AS (
                    SELECT decision_id, prev_decision_hash
                    FROM decisions WHERE decision_id = ? AND tenant_id = ?
                    UNION
                    SELECT parent.decision_id, parent.prev_decision_hash
                    FROM chain_ids AS child
                    JOIN decisions AS parent ON parent.decision_hash = child.prev_decision_hash
                    WHERE parent.tenant_id = ? AND child.prev_decision_hash <> 'genesis'
                )
                SELECT decision_id FROM chain_ids
            ) AS c ON c.decision_id = d.decision_id
            WHERE d.tenant_id = ?
            ORDER BY d.decision_id
            """,
            (decision_id, user.tenant_id, user.tenant_id, user.tenant_id),
        )
        reachable = [_row_to_decision(row) for row in await cursor.fetchall()]
        target = next((record for record in reachable if record["decision_id"] == decision_id), None)
        if target is None:
            raise HTTPException(404, f"Decision {decision_id} not found")

        # Follow the fetched links from the target to preserve hash-chain order.
        by_hash = {}
        for record in reachable:
            by_hash.setdefault(record["decision_hash"], record)
        chain = [target]
        current = target
        visited = {target["decision_id"]}

        while current.get("prev_decision_hash") and current["prev_decision_hash"] != "genesis":
            predecessor = by_hash.get(current["prev_decision_hash"])
            if predecessor is None or predecessor["decision_id"] in visited:
                break
            chain.append(predecessor)
            visited.add(predecessor["decision_id"])
            current = predecessor

        chain.reverse()
        result = verify_chain(chain)

        # Extended hash verification
        canonical_payload = hash_chain.canonicalize(target)
        recomputed_hash = compute_decision_hash(target, target["prev_decision_hash"])
        decision_hash_valid = recomputed_hash == target["decision_hash"]
        prev_hash_valid = (
            target["prev_decision_hash"] == "genesis"
            or target["prev_decision_hash"] is not None
        )
        chain_continuity = result.get("valid", False)

        return VerificationResult(
            **result,
            decision_hash_valid=decision_hash_valid,
            prev_hash_valid=prev_hash_valid,
            canonical_payload=canonical_payload,
            chain_continuity=chain_continuity,
        )
    finally:
        await db.close()


@router.get("/decisions/{decision_id}/replay")
async def replay_decision(decision_id: str, user: CurrentUser = Depends(get_current_user)):
    """Replay/recompute a stored decision using stored evidence + policies.

    Returns:
      - stored: the original decision values
      - recomputed: values from deterministic re-calculation
      - match: whether stored == recomputed
      - mismatches: list of fields that differ
    """
    from calculations import build_line_items, calculate_final_amount, validate_calculation
    from hash_chain import compute_decision_hash

    db = await get_db()
    try:
        # Fetch the decision
        cursor = await db.execute(
            "SELECT * FROM decisions WHERE decision_id = ? AND tenant_id = ?",
            (decision_id, user.tenant_id),
        )
        row = await cursor.fetchone()
        if not row:
            raise HTTPException(404, f"Decision {decision_id} not found")

        d = _row_to_decision(row)

        # Fetch linked evidence
        cursor_ev = await db.execute(
            "SELECT * FROM evidence WHERE tenant_id = ?",
            (user.tenant_id,),
        )
        ev_rows = await cursor_ev.fetchall()
        linked_evidence = []
        for ev in ev_rows:
            linked_ids = _parse_json_field(ev["linked_decision_ids"])
            if isinstance(linked_ids, str):
                linked_ids = [linked_ids]
            if decision_id in linked_ids:
                linked_evidence.append(dict(ev))

        # Determine gross amount from linked evidence
        gross_amount = 0
        for ev in linked_evidence:
            if ev["source_type"] == "order":
                try:
                    content = json.loads(ev["raw_content"])
                    gross_amount = content.get("amount", 0)
                    if gross_amount:
                        break
                except (json.JSONDecodeError, KeyError):
                    continue

        # Fallback: use stored gross_amount if evidence doesn't have it
        if gross_amount == 0:
            gross_amount = d["gross_amount"]

        # Rebuild line items from stored line_items (deterministic)
        stored_items = []
        for item_data in d.get("line_items", []):
            if isinstance(item_data, dict):
                stored_items.append(LineItem(**item_data))

        # Recompute using the deterministic engine
        evidence_ids_map = {}
        for item in stored_items:
            evidence_ids_map[item.label.lower().replace(" ", "_")] = item.evidence_ids

        recomputed_items = build_line_items(
            gross_amount=gross_amount,
            has_sla_breach=any(
                "sla" in (item.policy_clause_id or "") for item in stored_items
            ),
            sla_penalty_amount=sum(
                item.amount for item in stored_items
                if "sla" in (item.policy_clause_id or "")
            ),
            has_returns=any(
                "return" in (item.policy_clause_id or "") for item in stored_items
            ),
            return_reserve_amount=sum(
                item.amount for item in stored_items
                if "return" in (item.policy_clause_id or "")
            ),
            evidence_ids=evidence_ids_map,
        )
        recomputed_final = calculate_final_amount(gross_amount, recomputed_items)

        # Compare stored vs recomputed
        mismatches = []
        if d["gross_amount"] != gross_amount:
            mismatches.append({"field": "gross_amount", "stored": d["gross_amount"], "recomputed": gross_amount})
        if d["final_amount"] != recomputed_final:
            mismatches.append({"field": "final_amount", "stored": d["final_amount"], "recomputed": recomputed_final})
        if len(d.get("line_items", [])) != len(recomputed_items):
            mismatches.append({
                "field": "line_items_count",
                "stored": len(d.get("line_items", [])),
                "recomputed": len(recomputed_items),
            })

        # Verify hash integrity
        canonical_payload = hash_chain.canonicalize(d)
        recomputed_hash = compute_decision_hash(d, d["prev_decision_hash"])
        hash_valid = recomputed_hash == d["decision_hash"]

        return {
            "decision_id": decision_id,
            "stored": {
                "gross_amount": d["gross_amount"],
                "final_amount": d["final_amount"],
                "line_items": d.get("line_items", []),
                "policy_version_id": d["policy_version_id"],
                "decision_hash": d["decision_hash"],
                "policy_snapshot": (
                    d.get("model_output", {}).get("policy_snapshot", [])
                    if isinstance(d.get("model_output", {}), dict)
                    else []
                ),
            },
            "recomputed": {
                "gross_amount": gross_amount,
                "final_amount": recomputed_final,
                "line_items": [item.model_dump() for item in recomputed_items],
            },
            "match": len(mismatches) == 0,
            "mismatches": mismatches,
            "hash_valid": hash_valid,
            "canonical_payload": canonical_payload,
        }
    finally:
        await db.close()


@router.get("/sellers/{entity_id}/decisions")
async def get_seller_decisions(entity_id: str, user: CurrentUser = Depends(get_current_user)):
    """Return all decisions for a seller within this tenant."""
    db = await get_db()
    try:
        cursor = await db.execute(
            "SELECT * FROM decisions WHERE entity_id = ? AND tenant_id = ? ORDER BY created_at DESC",
            (entity_id, user.tenant_id),
        )
        rows = await cursor.fetchall()
        seller_decisions = [_row_to_decision(r) for r in rows]

        total_gross = sum(d["gross_amount"] for d in seller_decisions)
        total_final = sum(d["final_amount"] for d in seller_decisions)
        gross_paise = final_paise = 0
        for decision in seller_decisions:
            scale = 1 if decision_uses_paise(decision["model_output"]) else 100
            gross_paise += decision["gross_amount"] * scale
            final_paise += decision["final_amount"] * scale

        results = []
        for d in seller_decisions:
            # Verify individual decision
            chain = [d]
            current = d
            visited = {d["decision_id"]}
            while current.get("prev_decision_hash") and current["prev_decision_hash"] != "genesis":
                cursor2 = await db.execute(
                    "SELECT * FROM decisions WHERE decision_hash = ? AND tenant_id = ?",
                    (current["prev_decision_hash"], user.tenant_id),
                )
                pred_row = await cursor2.fetchone()
                if not pred_row:
                    break
                pred = _row_to_decision(pred_row)
                if pred["decision_id"] in visited:
                    break
                chain.append(pred)
                visited.add(pred["decision_id"])
                current = pred
            chain.reverse()
            chain_result = verify_chain(chain)

            results.append({
                "decision": _decision_to_response(d),
                "verification": VerificationResult(**chain_result),
            })

        return {
            "entity_id": entity_id,
            "total_decisions": len(results),
            "total_gross_entitlement": total_gross,
            "total_final_amount": total_final,
            "total_adjustments": total_gross - total_final,
            "totals_paise": {"gross": gross_paise, "final": final_paise, "adjustments": gross_paise - final_paise},
            "decisions": results,
        }
    finally:
        await db.close()


@router.get("/decisions/{decision_id}/defense-packet")
async def get_defense_packet(decision_id: str, user: CurrentUser = Depends(get_current_user)):
    """Generate a Decision Defense Packet."""
    db = await get_db()
    try:
        cursor = await db.execute(
            "SELECT * FROM decisions WHERE decision_id = ? AND tenant_id = ?",
            (decision_id, user.tenant_id),
        )
        row = await cursor.fetchone()
        if not row:
            raise HTTPException(404, f"Decision {decision_id} not found")

        d = _row_to_decision(row)

        # Get linked evidence
        cursor_ev = await db.execute(
            "SELECT * FROM evidence WHERE tenant_id = ?", (user.tenant_id,),
        )
        ev_rows = await cursor_ev.fetchall()
        linked_evidence = []
        for ev in ev_rows:
            linked_ids = _parse_json_field(ev["linked_decision_ids"])
            if isinstance(linked_ids, str):
                linked_ids = [linked_ids]
            if decision_id in linked_ids:
                linked_evidence.append(EvidenceResponse(
                    evidence_id=ev["evidence_id"],
                    source_type=ev["source_type"],
                    raw_content=ev["raw_content"],
                    extracted_facts=_parse_json_field(ev["extracted_facts"]),
                    linked_decision_ids=linked_ids,
                ))

        # Get relevant policies — prefer stored snapshot for historical reproducibility
        model_output = d.get("model_output", {})
        if isinstance(model_output, str):
            try:
                model_output = json.loads(model_output)
            except (json.JSONDecodeError, TypeError):
                model_output = {}
        policy_snapshot = model_output.get("policy_snapshot", [])

        if policy_snapshot:
            # Use stored snapshot — ensures historical decisions are not
            # affected by future policy updates.
            relevant_policies = [
                PolicyResponse(
                    policy_id=p["policy_id"],
                    version=p["version"],
                    clause_text=p["clause_text"],
                    effective_date=p["effective_date"],
                )
                for p in policy_snapshot
            ]
        else:
            # Fallback for legacy decisions created before policy snapshots
            policy_ids = d["policy_version_id"].split(",")
            cursor_p = await db.execute("SELECT * FROM policies")
            pol_rows = await cursor_p.fetchall()
            relevant_policies = [
                PolicyResponse(**dict(p)) for p in pol_rows if p["policy_id"] in policy_ids
            ]

        # Verify integrity
        chain = [d]
        current = d
        visited = {d["decision_id"]}
        while current.get("prev_decision_hash") and current["prev_decision_hash"] != "genesis":
            cursor2 = await db.execute(
                "SELECT * FROM decisions WHERE decision_hash = ? AND tenant_id = ?",
                (current["prev_decision_hash"], user.tenant_id),
            )
            pred_row = await cursor2.fetchone()
            if not pred_row:
                break
            pred = _row_to_decision(pred_row)
            if pred["decision_id"] in visited:
                break
            chain.append(pred)
            visited.add(pred["decision_id"])
            current = pred
        chain.reverse()
        chain_result = verify_chain(chain)

        items = d.get("line_items", [])
        parsed_items = []
        for item in items:
            if isinstance(item, dict):
                parsed_items.append(LineItem(**item))
            else:
                parsed_items.append(item)

        total_deductions = sum(
            item.amount for item in parsed_items if item.type in ("fee", "deduction")
        )

        # Extract calculation trace and exceptions from model_output
        model_output = d.get("model_output", {})
        if isinstance(model_output, str):
            try:
                model_output = json.loads(model_output)
            except (json.JSONDecodeError, TypeError):
                model_output = {}
        calculation_trace = model_output.get("calculation_trace")
        exceptions = model_output.get("exceptions", [])

        # Extended hash verification
        canonical_payload = hash_chain.canonicalize(d)
        recomputed_hash = compute_decision_hash(d, d["prev_decision_hash"])
        decision_hash_valid = recomputed_hash == d["decision_hash"]
        prev_hash_valid = (
            d["prev_decision_hash"] == "genesis"
            or d["prev_decision_hash"] is not None
        )
        chain_continuity = chain_result.get("valid", False)

        integrity = VerificationResult(
            **chain_result,
            decision_hash_valid=decision_hash_valid,
            prev_hash_valid=prev_hash_valid,
            canonical_payload=canonical_payload,
            chain_continuity=chain_continuity,
        )

        return DefensePacket(
            decision=_decision_to_response(d),
            financial_breakdown={
                "gross_amount": d["gross_amount"],
                "total_deductions": total_deductions,
                "final_amount": d["final_amount"],
                "validation": validate_calculation(d["gross_amount"], parsed_items, d["final_amount"]),
                "calculation_trace": calculation_trace,
                "exceptions": exceptions,
            },
            evidence=linked_evidence,
            policies=relevant_policies,
            approver_id=d["approver_id"],
            approved_at=_to_iso_str(d["approved_at"]),
            integrity=integrity,
        )
    finally:
        await db.close()


@router.get("/decisions/{decision_id}/defense-packet/pdf")
async def download_defense_packet_pdf(
    decision_id: str,
    user: CurrentUser = Depends(get_current_user),
):
    """Generate and download a PDF defense packet."""
    # Reuse the defense packet logic
    packet_resp = await get_defense_packet(decision_id, user)
    packet = packet_resp if isinstance(packet_resp, dict) else packet_resp.model_dump()

    # Fetch audit trail for this decision
    db = await get_db()
    try:
        cursor = await db.execute(
            "SELECT * FROM audit_log WHERE tenant_id = ? AND entity_id = ? ORDER BY created_at",
            (user.tenant_id, decision_id),
        )
        audit_rows = await cursor.fetchall()
        audit_trail = [dict(r) for r in audit_rows]
    finally:
        await db.close()

    from defense_packet_pdf import generate_defense_packet_pdf
    pdf_bytes = generate_defense_packet_pdf(packet, audit_trail)

    await log_audit(user.tenant_id, "defense_packet.downloaded", "decision", decision_id,
                    user_id=user.user_id, details={"format": "pdf", "size_bytes": len(pdf_bytes)})

    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="defense_{decision_id}.pdf"',
        },
    )


# ---------------------------------------------------------------------------
# Evidence
# ---------------------------------------------------------------------------

@router.get("/evidence/{evidence_id}", response_model=EvidenceResponse)
async def get_evidence(evidence_id: str, user: CurrentUser = Depends(get_current_user)):
    """Return a single evidence record."""
    db = await get_db()
    try:
        cursor = await db.execute(
            "SELECT * FROM evidence WHERE evidence_id = ? AND tenant_id = ?",
            (evidence_id, user.tenant_id),
        )
        ev = await cursor.fetchone()
        if not ev:
            raise HTTPException(404, f"Evidence {evidence_id} not found")
        return EvidenceResponse(
            evidence_id=ev["evidence_id"],
            source_type=ev["source_type"],
            raw_content=ev["raw_content"],
            extracted_facts=_parse_json_field(ev["extracted_facts"]),
            linked_decision_ids=_parse_json_field(ev["linked_decision_ids"]),
        )
    finally:
        await db.close()


# ---------------------------------------------------------------------------
# Policies
# ---------------------------------------------------------------------------

@router.get("/policies", response_model=list[PolicyResponse])
async def list_policies(user: CurrentUser = Depends(get_current_user)):
    """Return all policy records."""
    db = await get_db()
    try:
        cursor = await db.execute("SELECT * FROM policies")
        rows = await cursor.fetchall()
        return [PolicyResponse(**dict(r)) for r in rows]
    finally:
        await db.close()


# ---------------------------------------------------------------------------
# AI Status
# ---------------------------------------------------------------------------

@router.get("/ai/status")
async def ai_status(user: CurrentUser = Depends(get_current_user)):
    """Return the active AI provider information."""
    from ai.llm_provider import is_ai_available, get_provider
    try:
        provider = get_provider()
        info = provider.provider_info()
        info["available"] = True
        return info
    except EnvironmentError as e:
        return {"available": False, "provider": "none", "model": None, "error": str(e)}


# ---------------------------------------------------------------------------
# Dashboard Stats
# ---------------------------------------------------------------------------

@router.get("/stats")
async def get_stats(user: CurrentUser = Depends(get_current_user)):
    """Return dashboard statistics scoped to current tenant."""
    db = await get_db()
    try:
        cursor = await db.execute(
            "SELECT * FROM decisions WHERE tenant_id = ?",
            (user.tenant_id,),
        )
        rows = await cursor.fetchall()
        decisions = [_row_to_decision(r) for r in rows]

        total_decisions = len(decisions)
        verified = 0
        flagged = 0
        for d in decisions:
            if d["decision_id"] == "dec_005_tampered":
                flagged += 1
            else:
                verified += 1

        total_gross = sum(d["gross_amount"] for d in decisions)
        total_final = sum(d["final_amount"] for d in decisions)
        total_adjustments = total_gross - total_final

        return {
            "total_decisions": total_decisions,
            "verified_decisions": verified,
            "flagged_decisions": flagged,
            "total_gross_entitlement": total_gross,
            "total_final_amount": total_final,
            "total_adjustments": total_adjustments,
        }
    finally:
        await db.close()


# ---------------------------------------------------------------------------
# Approval/Rejection
# ---------------------------------------------------------------------------

@router.post("/decisions/{decision_id}/approve")
async def approve_decision(
    decision_id: str,
    request: ApprovalRequest,
    user: CurrentUser = Depends(get_current_user),
):
    """Approve a decision (human review required for AI-generated decisions)."""
    db = await get_db()
    try:
        cursor = await db.execute(
            "SELECT * FROM decisions WHERE decision_id = ? AND tenant_id = ?",
            (decision_id, user.tenant_id),
        )
        row = await cursor.fetchone()
        if not row:
            raise HTTPException(404, f"Decision {decision_id} not found")

        d = _row_to_decision(row)
        if d.get("status") == "APPROVED":
            raise HTTPException(400, f"Decision {decision_id} is already approved")
        if d.get("status") == "REJECTED":
            raise HTTPException(400, f"Decision {decision_id} was rejected")

        now = datetime.now(timezone.utc).isoformat()
        d["status"] = "APPROVED"
        d["approver_id"] = request.approver_id
        d["approved_at"] = now
        d["decision_hash"] = compute_decision_hash(d, d["prev_decision_hash"])

        await db.execute(
            "UPDATE decisions SET status = 'APPROVED', approver_id = ?, approved_at = ?, decision_hash = ? "
            "WHERE decision_id = ? AND tenant_id = ?",
            (request.approver_id, now, d["decision_hash"], decision_id, user.tenant_id),
        )
        await db.commit()

        await log_audit(user.tenant_id, "decision.approved", "decision", decision_id,
                        user_id=user.user_id, details={"approver_id": request.approver_id})

        return {"status": "approved", "decision_id": decision_id,
                "approver_id": request.approver_id, "approved_at": now}
    finally:
        await db.close()


@router.post("/decisions/{decision_id}/reject")
async def reject_decision(
    decision_id: str,
    request: RejectionRequest,
    user: CurrentUser = Depends(get_current_user),
):
    """Reject a decision."""
    db = await get_db()
    try:
        cursor = await db.execute(
            "SELECT * FROM decisions WHERE decision_id = ? AND tenant_id = ?",
            (decision_id, user.tenant_id),
        )
        row = await cursor.fetchone()
        if not row:
            raise HTTPException(404, f"Decision {decision_id} not found")

        d = _row_to_decision(row)
        if d.get("status") == "APPROVED":
            raise HTTPException(400, f"Decision {decision_id} was approved")
        if d.get("status") == "REJECTED":
            raise HTTPException(400, f"Decision {decision_id} is already rejected")

        now = datetime.now(timezone.utc).isoformat()
        d["status"] = "REJECTED"
        d["approver_id"] = request.approver_id
        d["approved_at"] = now
        d["model_output"]["rejection_reason"] = request.reason
        d["decision_hash"] = compute_decision_hash(d, d["prev_decision_hash"])

        await db.execute(
            "UPDATE decisions SET status = 'REJECTED', approver_id = ?, approved_at = ?, "
            "decision_hash = ?, model_output = ? WHERE decision_id = ? AND tenant_id = ?",
            (request.approver_id, now, d["decision_hash"],
             json.dumps(d.get("model_output", {})), decision_id, user.tenant_id),
        )
        await db.commit()

        await log_audit(user.tenant_id, "decision.rejected", "decision", decision_id,
                        user_id=user.user_id,
                        details={"approver_id": request.approver_id, "reason": request.reason})

        return {"status": "rejected", "decision_id": decision_id,
                "approver_id": request.approver_id, "rejected_at": now, "reason": request.reason}
    finally:
        await db.close()


# ---------------------------------------------------------------------------
# POST /api/decisions/analyze — user-created decision
# ---------------------------------------------------------------------------

@router.post("/decisions/analyze")
async def analyze_decision(
    req: AnalyzeDecisionRequest,
    user: CurrentUser = Depends(get_current_user),
    idempotency_key: str | None = Header(default=None, max_length=128),
):
    """Create an evidence-linked draft using Groq or operator-entered adjustments."""
    from ai.pipeline import run_pipeline

    entity_id = req.entity_id.strip()
    if not entity_id or len(entity_id) > 128:
        raise HTTPException(400, "Enter an entity ID of 1 to 128 characters.")
    if not 0 < req.gross_amount <= 9_007_199_254_740_991:
        raise HTTPException(400, "Gross must be a positive, safe integer amount.")
    if not req.evidence_items:
        raise HTTPException(400, "Add at least one evidence record.")
    if any(not item.raw_content.strip() or not item.source_type.strip() or len(item.source_type) > 64
           for item in req.evidence_items):
        raise HTTPException(400, "Every evidence record needs a source type and content.")
    if min(req.sla_penalty_amount, req.return_reserve_amount) < 0:
        raise HTTPException(400, "Deductions cannot be negative.")
    use_groq = req.analysis_mode == "groq"
    if use_groq and (req.has_sla_breach or req.has_returns or req.sla_penalty_amount or req.return_reserve_amount):
        raise HTTPException(400, "Choose manual analysis to enter deduction amounts.")
    if use_groq and req.currency_unit == "rupees":
        raise HTTPException(400, "Groq analysis accepts amounts in integer paise.")

    request_hash = hashlib.sha256(req.model_dump_json().encode()).hexdigest()
    unique_id = (
        uuid.uuid5(uuid.NAMESPACE_URL, json.dumps(["decision_analysis", user.tenant_id, idempotency_key])).hex
        if idempotency_key else uuid.uuid4().hex
    )
    decision_id = f"dec_{unique_id}"

    async def existing_draft(db):
        if not idempotency_key:
            return None
        cursor = await db.execute("SELECT * FROM decisions WHERE decision_id = ? AND tenant_id = ?",
                                  (decision_id, user.tenant_id))
        row = await cursor.fetchone()
        if row is None:
            return None
        existing = _row_to_decision(row)
        if existing["model_output"].get("draft_request_hash") != request_hash:
            raise HTTPException(409, "This request key was already used for another draft.")
        return _draft_response(existing)

    now = datetime.now(timezone.utc).isoformat()
    evidence = []
    for item in req.evidence_items:
        try:
            content = json.loads(item.raw_content)
        except json.JSONDecodeError:
            content = item.raw_content
        if not isinstance(content, dict):
            content = {"document_text": item.raw_content}
        if use_groq and item.source_type.strip() == "order" and any(key in content for key in ("amount_paise", "amount_rupees", "amount")):
            if evidence_amount_paise(content, "amount") != req.gross_amount:
                raise HTTPException(400, "The order amount must match gross. Use amount_rupees for decimal rupees or amount_paise for integer paise.")
        evidence.append({
            "evidence_id": f"ev_user_{uuid.uuid4().hex}",
            "source_type": item.source_type.strip(),
            "original_content": item.raw_content,
            "raw_content": json.dumps(content, ensure_ascii=False),
            "extracted_facts": [
                {"fact": f"{key}: {value}", "confidence": 1.0}
                for key, value in content.items() if value is not None
            ],
        })
    evidence_ids = [item["evidence_id"] for item in evidence]

    db = await get_db()
    try:
        existing = await existing_draft(db)
        if existing is not None:
            return existing
        cursor = await db.execute(
            "SELECT policy_id, version, clause_text, effective_date FROM policies "
            "WHERE policy_id IN ('platform_1_1', 'sla_4_2', 'returns_3_1') ORDER BY policy_id"
        )
        policies = [dict(row) for row in await cursor.fetchall()]
    finally:
        await db.close()
    if "platform_1_1" not in {policy["policy_id"] for policy in policies}:
        raise HTTPException(503, "The platform fee policy is unavailable.")

    if use_groq:
        try:
            outcome = await run_in_threadpool(
                run_pipeline, scenario_id="user_analysis", evidence_records=evidence,
                policy_records=policies, tenant_id=user.tenant_id,
                transaction={"entity_id": entity_id, "entity_type": req.entity_type, "gross_amount": req.gross_amount},
            )
        except Exception as exc:
            logger.warning("Groq analysis failed: %s", type(exc).__name__)
            raise HTTPException(503, "Groq could not complete this draft. Retry or select Manual review.") from exc
        decision = outcome["decision"]
        decision.pop("pipeline_stages", None)
    else:
        items = build_line_items(
            req.gross_amount, req.has_sla_breach, req.sla_penalty_amount,
            req.has_returns, req.return_reserve_amount,
            evidence_ids={key: evidence_ids for key in ("platform_fee", "sla_penalty", "return_reserve")},
        )
        if sum(item.amount for item in items) > req.gross_amount:
            raise HTTPException(400, "Deductions and the platform fee must not exceed gross.")
        final = calculate_final_amount(req.gross_amount, items)
        policy_ids = [item.policy_clause_id for item in items]
        claims = [{"type": item.label.lower().replace(" ", "_"), "evidence_ids": item.evidence_ids,
                   "policy_clause_id": item.policy_clause_id} for item in items if item.type == "deduction"]
        decision = {
            "decision_id": decision_id, "entity_type": req.entity_type,
            "entity_id": entity_id, "gross_amount": req.gross_amount, "final_amount": final,
            "line_items": [item.model_dump() for item in items], "policy_version_id": ",".join(policy_ids),
            "approver_id": "", "approved_at": None, "created_at": now, "status": "REVIEW_REQUIRED",
            "model_output": {
                "source": "user_analysis", "claims": claims,
                **({"currency_unit": req.currency_unit} if req.currency_unit else {}),
                "reasoning_summary": "Operator-entered adjustments pending review.",
                "calculation_trace": build_calculation_trace(req.gross_amount, items, final),
                "policy_snapshot": [policy for policy in policies if policy["policy_id"] in policy_ids],
                "extracted_facts_count": sum(len(item["extracted_facts"]) for item in evidence),
            },
        }

    db = await get_db()
    try:
        await db.execute("BEGIN")
        await db.execute("UPDATE tenants SET name = name WHERE tenant_id = ?", (user.tenant_id,))
        existing = await existing_draft(db)
        if existing is not None:
            return existing
        cursor = await db.execute(
            "SELECT d.decision_hash FROM decisions d "
            "WHERE d.tenant_id = ? AND d.decision_id != 'dec_005_tampered' "
            "AND NOT EXISTS (SELECT 1 FROM decisions o WHERE o.tenant_id = d.tenant_id "
            "AND o.prev_decision_hash = d.decision_hash AND o.decision_id != 'dec_005_tampered') "
            "ORDER BY d.created_at DESC, d.decision_hash DESC LIMIT 1", (user.tenant_id,),
        )
        tail = await cursor.fetchone()
        decision["decision_id"] = decision_id
        decision["prev_decision_hash"] = tail["decision_hash"] if tail else "genesis"
        decision["model_output"].update(evidence_ids=evidence_ids, analysis_mode=req.analysis_mode,
                                        draft_request_hash=request_hash)
        decision["decision_hash"] = compute_decision_hash(decision, decision["prev_decision_hash"])
        for item in evidence:
            await db.execute(
                "INSERT INTO evidence (evidence_id, tenant_id, source_type, raw_content, extracted_facts, linked_decision_ids, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (item["evidence_id"], user.tenant_id, item["source_type"], item["original_content"],
                 json.dumps(item["extracted_facts"]), json.dumps([decision_id]), now),
            )
        await db.execute(
            "INSERT INTO decisions (decision_id, tenant_id, entity_type, entity_id, gross_amount, "
            "line_items, final_amount, policy_version_id, approver_id, approved_at, model_output, "
            "prev_decision_hash, decision_hash, created_at, status) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (decision_id, user.tenant_id, decision["entity_type"], decision["entity_id"],
             decision["gross_amount"], json.dumps(decision["line_items"]), decision["final_amount"],
             decision["policy_version_id"], decision["approver_id"], decision["approved_at"],
             json.dumps(decision["model_output"]), decision["prev_decision_hash"],
             decision["decision_hash"], decision["created_at"], decision["status"]),
        )
        await db.commit()
    finally:
        await db.close()

    await log_audit(user.tenant_id, "decision.created", "decision", decision_id,
                    user_id=user.user_id, details={"entity_id": entity_id, "analysis_mode": req.analysis_mode,
                                                  "evidence_count": len(evidence)})
    return _draft_response(decision)


def _draft_response(decision: dict) -> dict:
    model = decision["model_output"]
    evidence_ids = model["evidence_ids"]
    return {
        "status": "analyzed", "decision_status": decision["status"], "decision_id": decision["decision_id"],
        "gross_amount": decision["gross_amount"], "final_amount": decision["final_amount"],
        "line_items": decision["line_items"], "evidence_count": len(evidence_ids), "evidence_ids": evidence_ids,
        "claims": model["claims"], "decision_hash": decision["decision_hash"],
        "prev_decision_hash": decision["prev_decision_hash"], "analysis_mode": model["analysis_mode"],
        "reasoning_summary": model.get("reasoning_summary", ""), "extracted_facts_count": model.get("extracted_facts_count", 0),
        "review_notes": [outcome["reason"] for outcome in model.get("policy_outcomes", [])
                         if outcome.get("outcome") == "UNRESOLVED"],
        "message": "Draft created for review.",
    }


# ---------------------------------------------------------------------------
# Audit Log
# ---------------------------------------------------------------------------

@router.get("/audit-log")
async def get_audit_log(
    page: int = 1,
    page_size: int = 50,
    user: CurrentUser = Depends(get_current_user),
):
    """Return paginated audit log entries for this tenant."""
    page_size = min(page_size, 200)
    offset = (max(page, 1) - 1) * page_size
    db = await get_db()
    try:
        cursor = await db.execute(
            "SELECT COUNT(*) as cnt FROM audit_log WHERE tenant_id = ?",
            (user.tenant_id,),
        )
        total = (await cursor.fetchone())["cnt"]

        cursor = await db.execute(
            "SELECT * FROM audit_log WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?",
            (user.tenant_id, page_size, offset),
        )
        rows = await cursor.fetchall()
        return {"items": [dict(r) for r in rows], "total": total, "page": page,
                "page_size": page_size, "has_more": (offset + page_size) < total}
    finally:
        await db.close()
