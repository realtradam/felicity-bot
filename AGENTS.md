# Felicity operational safety

## Always check production before running development

Before running `./bin/up`, `npm run dev`, or any other command that logs the bot into Discord, **check whether Felicity is running in production on Dokploy**. Never assume that a stopped local container means the token is unused.

- Dokploy: `http://xenifse1.chimera-dinosaur.ts.net:3000`
- Project: `felicity`; Compose service: `felicity-bot`; app name: `felicity-bot-ojxcoc`.
- Production source: `main`, `./docker-compose.prod.yml` at this repository's root.
- The existing local `.env` and production use the same bot application/token, serving every server the bot has been added to (currently including Notifs). Never print the token or commit credentials.

If production is running with the same token, stop it in Dokploy and confirm the bot container is stopped **before** starting development. If production status cannot be checked, do not start dev with that token. A genuinely separate Discord application/token may be used for development instead.

Before starting/resuming production, run `./bin/down` and confirm the local `felicity-dev` bot has stopped. Run exactly one instance per token: two instances can both answer commands and perform conflicting emoji mutations. There are intentionally no caller permission gates; do not add them as a deployment workaround.

## Dispatch agent API and chat threads

- The **only** caller gate is `!dispatch` restricted mode: the owner ID is hard-coded once in `src/agent/owner.ts` (`121809694691033089`), plus the owner's per-thread `!dispatch allow` list. It exists because chat threads drive a full-power agent on the owner's machine. Do not widen it, and do not copy it into other features. **Exception:** the Minah board bridge (`!minah board`) uses the same owner gate (`isOwner`, same restricted reply) for the same reason — propagated messages wake agents on the owner's machine. Reuse `src/agent/owner.ts`; never add a second owner id.
- The agent API is **off by default** (`AGENT_API_ENABLED=false`) because pushes to `main` auto-deploy. Only the token's SHA-256 (`AGENT_API_TOKEN_SHA256`) goes into Felicity's environment; the token itself lives in Dispatch's `/etc/dispatch/env`. Never print, log or commit either.
- Port 27431 is published only on `100.102.55.49` (prod, xenifse1's Tailscale IP) and `127.0.0.1` (dev). Never publish it on `0.0.0.0` or behind a Dokploy domain; `./bin/validate-compose` enforces this.
- `docs/agent-api.md` is the REST contract shared with Dispatch's `discord-bridge` plugin. Bump its contract version and tell the Dispatch side about any change.
- Dispatch connects to production Felicity at its Tailscale address. A dev bot with the API enabled would compete for the same token _and_ look like a second bridge target: follow the single-instance rule above.

Production was initialized with fresh data. Its `bot_data` volume is separate from `felicity-dev_bot_data`; do not overwrite, remove, or assume synchronization between them. Preserve the non-root runtime user and 30-second shutdown grace period.

Documentation-only changes and offline tests/builds do not require starting a Discord-connected bot. Run `./bin/secret-check` before committing or pushing. Never commit credentials, runtime data, or backups.
