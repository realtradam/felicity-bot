# Felicity on Dokploy — one service

Deploy the **bot repository** (`git@github.com:realtradam/felicity-bot.git`) as a single Docker Compose service on Dokploy. No image host, Nginx, domain or cross-service Docker network is needed. The only inbound port is the optional, tailnet-only agent API (below).

## Repository and build

1. Give Dokploy's GitHub App access to the bot repository.
2. Create a Compose deployment, choosing the repository and branch (`main` once committed/pushed).
3. Set Compose Path to `./docker-compose.prod.yml` (the repository root is this `bot/` folder, not the parent workspace).
4. Use a single-node Docker Compose deployment because SQLite lives on a local named volume.

The production Dockerfile builds TypeScript and native dependencies, prunes dev packages, and runs as a non-root user. The production Compose file uses init, health checks, a restart policy, a 30-second shutdown grace period, and a persistent `bot_data` volume mounted at `/app/data`. Source code is not bind-mounted.

## Automatic deployment

Dokploy auto-deploy is enabled for pushes to `main`. GitHub must have an active, push-only repository webhook pointing to `https://webhook.catgirls.rodeo/compose/<Dokploy deploy token>`, with content type `application/json`. The existing webhook forwarder relays it to the private Dokploy API; do not point GitHub directly at the LAN/Tailscale panel. Copy the actual deploy token from Dokploy; do not commit or log the token-bearing webhook URL. Without that repository webhook, enabling auto-deploy alone cannot deliver push events.

There is no GitHub Actions CI workflow. Checks/tests/builds remain available locally via `bin/`; run `./bin/secret-check` before committing or pushing. The webhook tells Dokploy to pull and rebuild the repository directly, without a GitHub Actions build job.

Stop the local `felicity-dev` bot before pushing to `main` or manually deploying production when they use the same token. Never start dev until production is confirmed stopped; see [operational safety](../AGENTS.md).

## Environment

Set these in Dokploy's Environment settings:

```dotenv
DISCORD_TOKEN=<production bot token>
DISCORD_CLIENT_ID=<Discord application ID>
PREVIEW_CACHE_SIZE=100
LOG_LEVEL=info
```

The bot serves every server it has been added to, so there is no server ID to configure; add it to each server through Discord's OAuth2 invite flow.

Use a separate Discord application/token for production when practical. Configure the bot's own Discord permissions and Message Content Intent as described in the README. Application preview emojis need no new server permission and do not use server slots. No application-level caller role/permission checks exist.

Do not set the retired `IMAGE_STORE_URL`, `IMAGE_STORE_TOKEN`, or `IMAGE_PUBLIC_URL` variables. They are no longer read. No external Docker bridge network needs creating. Do not add a public domain or any other host ports for the bot.

## Optional Dispatch agent API (port 27431, tailnet only)

This is Felicity's **first listening port**. `docker-compose.prod.yml` publishes it **only** on xenifse1's Tailscale address, `100.102.55.49:27431`, never on `0.0.0.0` or a public interface; `bin/validate-compose` fails if that changes. Do not add a Dokploy domain or Traefik route for it. The listener only starts when both of these are set in Dokploy's environment:

```dotenv
AGENT_API_ENABLED=true
AGENT_API_TOKEN_SHA256=<64-hex SHA-256 of the bearer token>
```

Without them (the default) nothing listens, `!dispatch` tells the owner the feature is off, and nothing else changes. Generate the token on a trusted machine (`openssl rand -hex 32`), put only its hash in Dokploy (`printf %s "$TOKEN" | sha256sum`), and give the token itself to Dispatch (`FELICITY_API_URL=http://100.102.55.49:27431`, `FELICITY_API_TOKEN=…` in `/etc/dispatch/env`). Never commit or log either. To rotate, change the hash and redeploy. To kill the bridge, set `AGENT_API_ENABLED=false` and redeploy.

Docker binds the published port to the Tailscale IP when the container starts. If `tailscaled` isn't up yet (e.g. right after a reboot of xenifse1), container start fails with "cannot assign requested address" until `restart: unless-stopped` retries succeed. Check `docker ps` after reboots.

Chat threads need **Create Public Threads**, **Send Messages in Threads**, **Add Reactions** and **Manage Threads** in the channels where they are used (see the README's invite bitfield). Chat state is in `agent.sqlite` on the same `bot_data` volume; back it up with the rest. The full contract is in [agent-api.md](agent-api.md).

## Optional OpenAI notifications

To enable the newly implemented reset/feature monitor after an authorized deployment, securely supply the **existing free-tier Gateway key** as `AI_GATEWAY_API_KEY` or `VERCEL_TOKEN` in Dokploy. The local `.env` is not automatically deployed. Both variables are optional; `OPENAI_RESET_ENABLED=false` explicitly disables monitoring. No key means no polling/inference, while saved registration and `!test openai-reset` remain available. The test command uses no Twitter/AI calls.

No paid X subscription or new service is needed: FxTwitter is polled roughly every minute, with no real-time/SLA guarantee. Keep Gateway auto-recharge disabled; the app only consumes existing credits using a fixed model, preflight checks and durable $0.05 lifetime notification budget. Notifications show the actual chosen-class confidence, not guaranteed accuracy. `notifications.sqlite` shares the existing bot data volume but is separate from emoji/history schema 5. Preserve/back up both. See [complete notification operations and limits](openai-notifications.md).

These changes do **not** add the key to production, start/stop a live bot, deploy, or perform a live notification test. Do not run a second instance with the production token to test them.

## Data and deployment

- Ensure the `bot_data` volume persists across redeployments. Back up the SQLite database plus legacy exports/metadata together while stopped.
- Original images are SQLite BLOBs. The 100-entry application-emoji cache is only for previews; its objects can be evicted/recreated without losing archived images.
- Schema 5 upgrades existing v1/v2/v3/v4 databases, preserves data and adds incremental scan coverage. Keep a snapshot before upgrading if rollback to older code is needed.
- Start the deployment and look for `Felicity is ready` in logs.
- Test `!help`, `!emoji list`, then non-destructive backups/scans before testing swaps/removals.
- Message commands need no registration. Slash commands are not supported.
- Use one bot instance per SQLite data volume. Do not run a second copy of the same bot concurrently for normal operation.

Dokploy's health status reads the bot's readiness heartbeat. Restart policies restart exited processes but do not automatically restart merely unhealthy ones; configure platform monitoring accordingly. Outgoing HTTPS/WebSocket access is required for Discord and imported image sources.

## Preview cache behavior

`PREVIEW_CACHE_SIZE` accepts 10–2,000; 100 is recommended. New library pages reuse previews and evict least-recently-used Felicity-managed application emoji as needed. Current-page previews are protected through send. Old messages may lose preview rendering after eviction because Discord assigns new IDs to re-uploads. Server emoji and archived usage identity are independent of those previews.

No separate web service is necessary for inline previews. If a future feature needs permanent public image URLs or a web gallery, it can be added as a sibling repository without moving this bot again.
