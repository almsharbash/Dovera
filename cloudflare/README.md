# Dovera — Cloudflare test deployment

This is an isolated infrastructure test on the `dovera-foundation` branch. It does not replace the app's current backend and is not production chat infrastructure.

## What this test deploys

- The existing static Dovera files, served as Worker static assets.
- `GET /api/health`, a no-storage health check.
- `/ws/{temporary-room-id}`, a short-lived WebSocket relay using a Durable Object.

## Important safety limits

- This relay is deliberately a test-only transport probe. It has no user authentication, phone-number ownership verification, encryption protocol, contact authorization, message persistence, or abuse controls.
- It accepts only small JSON test messages with `type: "test"`; do not send private messages, files, phone numbers, or real user data.
- Room IDs must be random, temporary values of 32–64 URL-safe characters. They are not an authentication mechanism.
- No chat history or media is stored by this test Worker. Durable Objects coordinate live test connections only.
- Do not connect the production chat UI to this relay. A secure identity/session design and end-to-end encryption must be implemented and reviewed first.

## Cloudflare Workers setup

Create a Worker from the GitHub repository and select branch `dovera-foundation` for preview/testing. Use the repository root as the root directory.

- Build command: leave blank.
- Deploy command: `npx wrangler deploy`
- Preview command: `npx wrangler versions upload` is not suitable for Durable Objects; use the preview workflow offered by the dashboard only if it supports this configuration. Do not promote a preview to production.

The repository includes `wrangler.jsonc`, which defines static assets, the health route, and the temporary Durable Object relay.

After deployment, check:

1. Open `https://YOUR-WORKER.workers.dev/api/health`; it should return JSON with `"ok": true`.
2. Test a WebSocket from two separate devices using the same random temporary room ID. Both should receive a short test message.
3. Confirm that the worker remains within the current Free plan quotas.

## Production is not ready

Real Dovera messaging requires a secure account/device identity, authorization for every recipient, end-to-end encryption, delivery acknowledgements, offline queue policy, rate limits, abuse protection, and a reviewed call-signaling design. Phone numbers entered without verification cannot prove ownership. Free-plan quotas and availability are not guaranteed without limits.
