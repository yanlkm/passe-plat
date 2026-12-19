# passe-plat Worker

The server side of [passe-plat](../README.md): a Cloudflare Worker (TypeScript) with a D1 database and a KV
namespace. It receives the hook events, serves the MCP tools at `/mcp`, and is its own OAuth 2.1 authorization
server.

## Deploy

### With the button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/yanlkm/passe-plat/tree/main/worker)

The button only works on a public repository. It creates the D1 database and the KV namespace on your account,
asks for the two secrets below, and runs the `deploy` script, which applies the migrations first.

### From a clone

```bash
cd worker && npm ci
npx wrangler login
npx wrangler deploy                      # first time: creates D1 and KV, writes their ids to wrangler.jsonc
npx wrangler secret put HOOK_TOKEN       # openssl rand -hex 32
npx wrangler secret put OWNER_SECRET     # openssl rand -hex 32
npm run deploy                           # applies the migrations, then deploys
```

Do not commit the ids `wrangler deploy` writes back if you share the repository: keep them in an untracked
copy (`wrangler.prod.jsonc` is git-ignored) and pass `-c wrangler.prod.jsonc`.

## Configuration

| Name | Kind | Meaning |
| --- | --- | --- |
| `HOOK_TOKEN` | secret, required | Bearer token of the plugin (hooks and channel). Absent: every hook is refused. |
| `OWNER_SECRET` | secret | Typed on the consent page to prove you are the owner. Ignored when shorter than 16 characters. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | secrets, optional | Switch the owner check to a GitHub OAuth App (callback `https://<worker>/callback`). Takes precedence over `OWNER_SECRET`. |
| `GITHUB_ALLOWED` | secret, GitHub mode | Allowed accounts, comma-separated numeric ids (preferred) or logins. An all-digit entry is matched against the id only, never the login. Empty: nobody gets a token. |
| `PUBLIC_URL` | var, optional | OAuth issuer, without trailing slash. Default: the origin of the request. |
| `RETENTION_DAYS` | var, optional | Days before the daily purge deletes a row. Default 30, from 1 to 365. |
| `STORE_REPORTS` | var, optional | `final` (default): only end-of-turn messages containing `RAPPORT FINAL` are stored. `all`: every end of turn. |
| `TZ_DISPLAY` | var, optional | Time zone of dates in tool output. Default `Europe/Paris`. |
| `ALLOWED_HOSTNAMES` | var, optional | Custom hostnames accepted by the MCP handler, comma-separated. |

With neither `OWNER_SECRET` nor the GitHub pair, nobody can connect to `/mcp`.

## Endpoints

| Route | Auth | Role |
| --- | --- | --- |
| `POST /hook`, `/hook/idle`, `/hook/permission` | `HOOK_TOKEN` | Hook events. Answer `204` with no body. |
| `POST /pull` | `HOOK_TOKEN` | Channel heartbeat. Body `{project, session_id?, hold?}`. Returns `{instructions, verdicts}`, each row handed out once. With `hold: true` it only records the heartbeat. |
| `POST /permission-request` | `HOOK_TOKEN` | A permission request relayed by the channel. Description and arguments are kept whole up to 40,000 characters each; beyond that, head and tail with an explicit cut marker. The row is deleted when its verdict is handed out. |
| `/mcp` | OAuth access token | The four MCP tools. |
| `/authorize`, `/callback`, `/oauth/*`, `/.well-known/*` | public | OAuth: consent page, GitHub return, token and registration endpoints, metadata. |

Instructions and verdicts are withdrawn with a single `UPDATE … RETURNING`, so two concurrent polls cannot
both receive the same row. A channel that announces its `session_id` receives what targets that session plus
what targets its project without a session; a channel that does not only receives the latter.

### bypassPermissions

The Worker keeps the last `permission_mode` seen in a session's hook events. While it is `bypassPermissions`:

- `send_instruction` refuses, whether the session is targeted by id or through its project;
- `/pull` hands nothing over to that session's channel, nor to a channel without a session id while an open
  session of the same project is in that mode. Queued rows stay queued until the mode changes or they expire.

## Data model

`migrations/` holds the schema: `sessions` (one row per session, with its last permission mode), `reports`, `instructions`,
`permission_requests`, `channel_seen` (heartbeats). Timestamps are epoch milliseconds.

## Develop and test

```bash
npm run typecheck
npm test            # test/run-all.sh: starts two local instances, runs every suite, stops them
```

| Suite | Instance | Covers |
| --- | --- | --- |
| `test/local.test.mjs` | `:8787`, `test/github.vars` | State machine, reports, `/pull`, session targeting, permission relay, `bypassPermissions` refusal, MCP tools. |
| `test/oauth.test.mjs` | same | Full OAuth flow against a fake GitHub on port 9911, allowlist, replay and PKCE refusals. |
| `test/owner.test.mjs` | `:8788`, `test/owner.vars` | Owner-secret mode, issuer derived from the request, default report storage. |

`test/*.vars` hold test-only values. `MCP_TOKEN` there is a static token for `/mcp` that exists for local
tests; do not set it in production.
