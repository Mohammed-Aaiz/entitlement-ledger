# EntitlementLedger

> "Payments tell you what happened. EntitlementLedger reconstructs why."

A financial decision-provenance system for marketplace finance teams. Reconstructs the evidence, policy, and approval chain behind seller financial decisions.

## Quick Start

### Local demo on Windows

Use Python 3.11 and Node.js 22. Open two PowerShell terminals from the repository root.

```powershell
cd backend
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe run.py --demo
```

```powershell
cd frontend
npm.cmd ci
npm.cmd run dev
```

Open [the app](http://localhost:5173) and sign in with `admin@demo.ledger` and `demo1234`. The [API docs](http://localhost:8000/docs) and [readiness check](http://localhost:8000/ready) are on port `8000`.

The demo writes to `backend/entitlement_demo.db`. The seeded decisions, audit trail, Defense Packet exports, reconciliation demo, and Razorpay event simulator work without external credentials. In **Razorpay Events**, simulate a payment and then process it to create a ledger decision. In **Finance Control Room**, run the demo dataset and open an exception to inspect its evidence.

### Optional Groq AI

Set `GROQ_API_KEY` in `backend/.env` to enable decision analysis, AI investigation, and Finance Support. The default model is `openai/gpt-oss-120b`. You can set `GROQ_MODEL` to override it. The Groq key is used by the backend.

Open **New Decision** to create a draft. Enter gross and any manual adjustments in rupees, such as `1,250.75`. The API receives integer paise and the ledger preserves that precision. Evidence accepts plain text or JSON. In structured evidence use `amount_rupees` for rupees or `amount_paise` for paise. To verify policy deductions, provide `order_id` with order and delivery records, `delay_business_days` for SLA, and the processed `refund_id`, amount, and `within_return_window: true` for a return. Groq extracts and cites evidence. Deterministic checks confirm deductions and persist a draft for review. Manual review is also available without a Groq key.

### Optional Razorpay Test Mode

Create `backend/.env` from `backend/.env.example` if needed. Set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET`, then run `python run.py` from `backend` using the virtual environment. Razorpay needs a public HTTPS endpoint for webhook delivery. Use `/api/webhooks/razorpay` as the webhook path.

### Tests

```powershell
cd backend
.\.venv\Scripts\python.exe -m pytest -q
```

From `frontend`, run `npm.cmd run build` and `npm.cmd run lint`.

## Architecture

```
Backend (Python/FastAPI/SQLite)
├── main.py              # FastAPI app with CORS + routers
├── database.py          # SQLite schema and connection
├── models.py            # Pydantic request/response models
├── calculations.py      # Deterministic financial engine
├── hash_chain.py        # Tamper-evident SHA-256 chain
├── seed_data.py         # 5 demo scenarios
├── routes.py            # Core API endpoints
├── razorpay_routes.py   # Webhook ingestion + simulator + events API
├── razorpay_client.py   # Minimal Razorpay REST client
├── razorpay_events.py   # Persisted event store (idempotent)
├── ai/
│   ├── llm_provider.py  # Groq runtime provider and benchmark adapters
│   ├── extraction.py    # Evidence extraction via LLM
│   ├── reasoning.py     # Claim reasoning via LLM
│   ├── pipeline.py      # Full AI pipeline orchestrator
│   └── test_mocks.py    # Mock responses for offline tests
└── test_*.py            # Offline backend test suite

Frontend (React/TypeScript/Vite/Tailwind)
└── src/
    ├── api/             # Types and API client
    ├── lib/             # Formatting utilities
    └── pages/           # Dashboard, DecisionDetail, AuditTrail,
                         # SellerProfile, EvidenceView, DefensePacket,
                         # RazorpayEvents
```

## Key Design Decisions

1. **AI does NOT determine amounts** — The LLM extracts facts and claims. Deterministic Python functions calculate all financial amounts.

2. **Tamper-evident hash chain** — Each decision's hash includes the previous decision's hash. Content canonicalization ensures deterministic hashing.

3. **Evidence-linked decisions** — Every deduction links to specific evidence records and policy clauses.

4. **Defense Packet** — Complete evidence package for dispute resolution including financial breakdown, all evidence, applicable policies, and integrity verification.

5. **Groq AI** — Groq handles evidence analysis and finance support. The financial engine remains deterministic.

6. **Razorpay as evidence source** — Webhook events become financial evidence records. The AI interprets them alongside operational evidence.

## Scenarios

| # | Name | What It Shows |
|---|------|--------------|
| 1 | Return + SLA Breach | Primary: ₹100K → ₹75K with 3 deductions |
| 2 | Late Delivery | Platform fee + SLA penalty |
| 3 | Complaint No Penalty | AI determines deduction is NOT justified |
| 4 | Multiple Decisions | Same seller, different orders |
| 5 | Tampered Decision | Hash chain integrity detection |

## API Endpoints

### Core
- `GET /api/stats` — Dashboard statistics
- `GET /api/decisions` — List all decisions
- `GET /api/decisions/{id}` — Decision detail
- `GET /api/decisions/{id}/evidence` — Linked evidence
- `GET /api/decisions/{id}/verify` — Verify hash chain
- `GET /api/decisions/{id}/defense-packet` — Defense packet
- `GET /api/sellers/{id}/decisions` — Seller decision history
- `POST /api/scenarios/{id}/run` — Run a scenario

### AI
- `GET /api/ai/status` — Active AI provider info

### Razorpay
- `POST /api/webhooks/razorpay` — Webhook ingestion (raw-byte HMAC-SHA256 verification)
- `POST /api/webhooks/razorpay/simulate` — Local webhook simulator
- `GET /api/razorpay/events` — List stored financial events
- `GET /api/razorpay/events/{id}` — Get event detail
- `POST /api/razorpay/events/{id}/process` — Process event into evidence + decision
- `GET /api/razorpay/connection` — Razorpay configuration status
- `GET /api/razorpay/status` — Integration status (live/demo)

## Razorpay → Ledger Flow

```
Razorpay Event (webhook/API/simulator)
  ↓
Canonical Event (normalized, source-tagged)
  ↓
Evidence Record (deterministic fact extraction)
  ↓
Financial Claims (platform fee from policy)
  ↓
Deterministic Calculation (gross → deductions → final)
  ↓
Decision (with hash chain)
  ↓
Audit Trail / Defense Packet
```

### Processing a Razorpay Event

```bash
# 1. Simulate a payment event
POST /api/webhooks/razorpay/simulate
{"event_type": "payment.captured", "amount": 100000}

# 2. Process into ledger
POST /api/razorpay/events/{event_id}/process
→ creates Evidence + Decision + links to hash chain

# 3. View the decision
GET /api/decisions/{decision_id}
→ shows Razorpay source metadata, financial breakdown, hash
```

### Security

- **Webhook verification**: Raw-byte HMAC-SHA256 with constant-time comparison
- **Missing secret**: HTTP 503 (webhook rejected, no event created)
- **Invalid signature**: HTTP 401
- **Unverified live webhooks**: Cannot be processed into evidence (HTTP 403)
- **Simulator**: Always tagged `source=local_simulator`, works without credentials
- **Secrets**: Never exposed in API responses, logs, or evidence records

## Live Razorpay vs Local Simulator

| | Live Razorpay Webhook | Local Webhook Simulator |
|---|---|---|
| **Source** | Real Razorpay Test Mode | `POST /api/webhooks/razorpay/simulate` |
| **Requires** | Public HTTPS endpoint + credentials | Nothing |
| **Signature** | Verified via `RAZORPAY_WEBHOOK_SECRET` | No signature required |
| **Use case** | Production integration | Development, demo, hackathon |
| **Endpoint** | `POST /api/webhooks/razorpay` | `POST /api/webhooks/razorpay/simulate` |

## Environment Variables

See `backend/.env.example` for all configuration options. Key variables:

- `GROQ_API_KEY` — Enables Groq AI features
- `GROQ_MODEL` — Groq model (default: `openai/gpt-oss-120b`)
- `RAZORPAY_KEY_ID` — Optional: Razorpay test-mode key
- `RAZORPAY_KEY_SECRET` — Optional: Razorpay secret
- `RAZORPAY_WEBHOOK_SECRET` — Optional: Webhook signature verification
