# AI Usage Dashboard: guide for contributors and coding agents

A local Windows dashboard for the token usage of AI coding agents. Correct numbers come before polish. Read docs/DATA_MODEL.md before changing collection and docs/DESKTOP.md before changing the desktop app.

## Structure

- `backend/app`: collection, normalization, SQLite (native `node:sqlite`) and the local API. Node ES modules.
- `frontend/src`: React, TypeScript, Vite and Recharts.
- `desktop`: the Electron shell. `scripts`: packaging and checks. `tests`: accounting, failure, boundary and API cases.
- ccusage is pinned and started directly, without a shell. The second pin, `ccusage-newer`, reads only the agents marked `newer` in `backend/app/agents.js`. Don't point other agents at it: it counts their saved history differently.

## Commands

- `npm ci`, `npm run build`, `npm start` (http://127.0.0.1:4387), `npm run desktop`
- `npm test`: synthetic records only. `npm run validate`: reconciles the real usage on this computer.
- `npm run desktop:build`, then `npm run desktop:zip`.
- Frontend development: `npm start` plus `npm run dev` (port 5173, proxied to 4387).

## Rules

- Never guess command-line flags, fields, time zones, costs or token meanings. Check the installed help and JSON, and the official source of the pinned version.
- Raw `totalTokens` is not `freshTokens`. Cache reads and writes stay separate. Codex reasoning is already part of output. Hermes reports extra reasoning and files a session under its start day.
- Unknown or unpriced cost must never look free. Keep fallback and missing-price markers, and keep source values apart from derived ones.
- Each database has one calendar, the time zone in its `timezone` metadata. Never use the computer's zone directly for saved days. Date ranges include both ends. The session table always shows the full history.
- Use deterministic identities and one transaction per source. Keep old data on errors and unexplained decreases. Never append cumulative reports.
- Listen on loopback only and keep the Host and Origin checks. No external assets, telemetry or uploads.
- After updating Electron, compare `refusedPorts` in `backend/app/main.js` with Chromium's `net/base/port_util.cc`. The tests cannot tell when a new port is missing.
- Avoid extra dependencies and restructuring. After collection changes, run both `npm test` and `npm run validate`. After frontend changes, build and look at the result.

## Private data

- Never commit credentials, agent logs, databases, screenshots of real usage, handoff notes or work logs. Use synthetic records in tests and screenshots.
- The interface, the release and its files show the name "AI Usage Dashboard" without a version number. The number in `package.json` is internal.
