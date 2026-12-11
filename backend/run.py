"""Run the EntitlementLedger backend server."""
import argparse
import os
import secrets
from pathlib import Path

import uvicorn


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--demo", action="store_true",
        help="Use a separate SQLite demo database, seeded data, and local AI only.",
    )
    args = parser.parse_args()
    if args.demo:
        # Keep the local demo independent of a checkout's configured integrations.
        for name in (
            "DATABASE_URL", "PRODUCTION_PROVIDER", "ENVIRONMENT",
            "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET",
            "GROQ_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY",
        ):
            os.environ[name] = ""
        os.environ.pop("VERCEL", None)
        os.environ.update(
            ENV="development",
            SEED_DATA="true",
            EL_DB_PATH=str(Path(__file__).resolve().with_name("entitlement_demo.db")),
            CORS_ORIGINS="http://localhost:5173,http://127.0.0.1:5173",
            JWT_SECRET_KEY=secrets.token_urlsafe(48),
            OLLAMA_BASE_URL="http://127.0.0.1:11434",
            OLLAMA_MODEL=os.environ.get("OLLAMA_MODEL") or "qwen3.5:2b",
        )

    uvicorn.run(
        "main:app",
        host="127.0.0.1" if args.demo else "0.0.0.0",
        port=8000,
        reload=True,
    )


if __name__ == "__main__":
    main()
