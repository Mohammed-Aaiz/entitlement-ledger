# EntitlementLedger frontend

React and TypeScript workspace for settlement review, evidence, audit, and reconciliation.

```powershell
npm.cmd ci
npm.cmd run dev
npm.cmd run build
npm.cmd run lint
```

Vite serves the workspace on port 5173 and forwards `/api` to port 8000. See the [root README](../README.md) for demo credentials, backend setup, and Groq configuration.

The [workspace shell](src/App.tsx) loads each screen on demand. The [overview](src/pages/Home.tsx) initially displays static artwork and loads Floating Lines after a desktop user enables it. Shared workspace styles live in [workspace.css](src/workspace.css).

In production, [vercel.json](vercel.json) forwards API requests to the FastAPI deployment and serves the React app for direct links.
