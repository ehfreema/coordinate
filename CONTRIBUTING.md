# Contributing to Coordinate

Thanks for helping improve **Coordinate** (public name; packages remain
`@t3-board/shared`, `@t3-board/server`, `coordinate-agent`, and MCP tools
remain `board_*` so existing installs keep working).

## Development setup

Requirements: **Node >= 22** (the Docker image uses `node:22-slim`).

```sh
git clone <repo-url> t3-board && cd t3-board
npm ci
npm run build
npm run typecheck
npm test
```

Repo layout:

```text
packages/
  shared/    envelope types, protocol version, wire schemas
  server/    self-hosted board server (Discord bot, SQLite, WSS)
  client/    per-developer daemon (MCP tools, Web Control Center, hooks)
```

Useful references before changing behaviour: `PLAN.md` (design and locked
invariants), `ENVELOPE.md` (wire protocol v1 — versioned separately from
code), and `SECURITY.md` (security boundaries). If your change alters the
wire contract, bump the protocol/envelope versions and update `ENVELOPE.md`
in the same PR.

## Pull request expectations

- Keep PRs focused; one concern per PR where practical.
- `npm run typecheck` and `npm test` must pass (CI runs both).
- Add or update tests for behaviour changes, following the conventions in
  `packages/*/test/`.
- Preserve public compatibility: package names (`@t3-board/*`), CLI commands
  (`npm run forum`, `npm run peers`, `./scripts/install-client.sh`),
  environment variables (`BOARD_*`, `DISCORD_*`, `SERVER_*`), and MCP tool
  names (`board_*`) must keep working for existing installs.
- Update `README.md` / `.env.example` when you add user-facing behaviour or
  configuration.

## Security and secret hygiene

- Never commit `.env`, `client.env`, peer secrets, bot tokens, or any real
  Discord IDs/hostnames — use the placeholders in `.env.example`
  (`<your-discord-guild-id>`, `acme/my-app`, `wss://coordinate.example.com/link`).
- Never put real values in tests, fixtures, screenshots, or commit messages.
  If a secret was ever pasted anywhere, rotate it.
- The Discord bot token must exist **only on the server**; clients hold only
  their per-peer secret (stored SHA-256 hashed server-side). See
  `SECURITY.md` for the full model, and report vulnerabilities privately as
  described there — never in a public issue.
