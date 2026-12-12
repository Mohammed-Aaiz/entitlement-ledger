# EntitlementLedger

EntitlementLedger helps marketplace finance teams explain seller settlements. It connects each decision to the underlying evidence, policy rules, calculation, and approval history.

[Open the workspace](https://entitlement-ledger-9ypk.vercel.app/) · [API reference](https://entitlement-ledger.vercel.app/docs)

## What you can do

| Workspace | Use it to |
| --- | --- |
| **Overview** | Open a recent decision, check Groq availability, or jump to a finance tool. |
| **Decisions** | Search across the ledger by decision or seller ID, filter by review status, and inspect deductions and supporting evidence. |
| **New decision** | Prepare a settlement draft using Groq analysis or manual review. |
| **Audit trail** | Verify the hash chain and inspect the records in chain order. |
| **Defense packet** | Export the calculation, evidence, policy references, and integrity result as PDF or JSON from a decision. |
| **Finance control room** | Run reconciliation and investigate exceptions using their calculation and evidence. |
| **Finance support center** | Ask Groq to explain findings supported by reconciliation data. |
| **Payment events** and **Scenario lab** | Inspect Razorpay events or run prepared settlement cases. |

The responsive interface uses static wave artwork on the overview by default. The WebGL effect loads only when a desktop user chooses **Play waves**. Smaller screens and reduced-motion settings use the static artwork. Workspace screens load as you navigate, and decision records render while their integrity check runs.

## Run the local demo

Install Python 3.11 and Node.js 22.12 or newer. Start the API and frontend in separate terminals.

**API from the repository root on Windows PowerShell**

```powershell
cd backend
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe run.py --demo
```

**Frontend from the repository root**

```powershell
cd frontend
npm.cmd ci
npm.cmd run dev
```

Open [the local workspace](http://localhost:5173/) and select **Open demo workspace**, or sign in with `admin@demo.ledger` and `demo1234`. The API also exposes [interactive documentation](http://localhost:8000/docs) and a [readiness endpoint](http://localhost:8000/ready).

The demo stores data in `backend/entitlement_demo.db`. Start with **Decisions** to open a seeded record, inspect its evidence, and download its defense packet. Visit **Audit trail** to verify the chain. **Scenario lab**, the reconciliation demo, and the Razorpay simulator work with local demo data.

## Create a settlement decision

1. Open **New decision** and enter a seller ID and gross amount in rupees, such as `1,250.75`. The form converts the amount to integer paise before sending it.
2. Attach evidence as text excerpts or JSON records. Use `amount_rupees` for rupees or `amount_paise` for integer paise. Match the `order_id` across order and delivery records. Include `delay_business_days` for SLA review. For a return, include a processed `refund_id`, the refund amount, and `within_return_window: true`.
3. Choose **Groq analysis** to extract and cite evidence against the applicable policy, or choose **Manual review** to enter agreed adjustments directly.
4. Review the resulting calculation, evidence links, and status. The financial engine calculates the final amount before the decision goes to review.

For local Groq analysis, add `GROQ_API_KEY` to `backend/.env` and restart the API. The default model is `openai/gpt-oss-120b`. Set `GROQ_MODEL` to select a different Groq model. Manual review and the deterministic reconciliation path work without a Groq key.

## Razorpay test mode

Copy [the backend environment template](backend/.env.example) to `backend/.env`. Configure `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET`. Start the API with `python run.py` from the activated backend environment. Point Razorpay at a public HTTPS endpoint with the path `/api/webhooks/razorpay`.

The webhook handler validates the raw request with HMAC-SHA256. The local simulator tags its records as `local_simulator`. Verified events can become evidence for a ledger decision through **Payment events**.

## Architecture

```text
React + TypeScript + Vite
  → FastAPI
    → Evidence extraction and policy reasoning with Groq
    → Deterministic settlement calculation
    → Decision record, evidence links, and hash-chain entry
    → SQLite for the local demo or PostgreSQL with DATABASE_URL
```

- [Frontend](frontend/) contains the workspace, authentication, and API client. Vite forwards `/api` to port 8000 locally.
- [Backend](backend/) contains the decision and audit API, financial engine, Razorpay ingestion, and reconciliation workflows.
- The [Vercel frontend](frontend/vercel.json) forwards `/api` to the deployed [FastAPI project](backend/vercel.json). Keep secrets such as `JWT_SECRET_KEY`, `DATABASE_URL`, and `GROQ_API_KEY` in the backend project environment.

### API entry points

| Endpoint | Purpose |
| --- | --- |
| `GET /api/decisions` | List decisions using `q`, `status`, `page`, and `page_size`. |
| `POST /api/decisions/analyze` | Prepare a settlement draft. |
| `GET /api/decisions/{id}/evidence` | Fetch source records linked to a decision. |
| `GET /api/decisions/verify-all` | Verify the tenant's ledger chain. |
| `GET /api/decisions/{id}/defense-packet` | Fetch the packet as JSON. Append `/pdf` for the PDF. |
| `GET /api/ai/status` | Check configured analysis availability. |
| `POST /api/reconciliation/support/ask` | Ask a finance support question. |
| `POST /api/webhooks/razorpay` | Receive a signed Razorpay event. |

## Checks

Run the backend suite from `backend` and the frontend build and lint from `frontend`.

```powershell
# backend
.\.venv\Scripts\python.exe -m pytest -q

# frontend
npm.cmd run build
npm.cmd run lint
```

See [provider architecture](docs/provider-architecture.md) and the [benchmark reports](docs/benchmark/) for implementation and evaluation details.
