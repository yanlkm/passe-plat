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

**The migrations go before the code.** `npm run deploy` does it in that order. A bare `wrangler deploy` on a
database that already exists puts the new code on the old schema: until the migrations are applied, `/pull`
fails (no instruction and no verdict reaches any relay), and so do `status` and the owner-secret login, which
read or write what the last migration adds. The bare command above is only for the first deployment, when no
relay polls yet.

## Configuration

| Name | Kind | Meaning |
| --- | --- | --- |
| `HOOK_TOKEN` | secret, required | Bearer token of the plugin (hooks and channel). Absent or shorter than 32 characters: every hook is refused (`401`). |
| `MCP_TOKEN` | secret, tests only | A static token accepted at `/mcp` in place of an OAuth access token: whoever holds it has every tool, without the owner check. It exists for the local tests; do not set it in production. If you set it all the same, use 32 random characters at least: nothing in the code checks its length, and `/mcp` has no limit of tries. |
| `OWNER_SECRET` | secret | Typed on the consent page to prove you are the owner. Ignored when shorter than 16 characters. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | secrets, optional | Switch the owner check to a GitHub OAuth App (callback `https://<worker>/callback`). Takes precedence over `OWNER_SECRET`. |
| `GITHUB_ALLOWED` | secret, GitHub mode | Allowed accounts, comma-separated numeric ids (preferred) or logins. An all-digit entry is matched against the id only, never the login. Empty: nobody gets a token. |
| `PUBLIC_URL` | var, optional | OAuth issuer, without trailing slash. Default: the origin of the request. |
| `RETENTION_DAYS` | var, optional | Days before the daily purge deletes a row. Default 30, from 1 to 365. |
| `STORE_REPORTS` | var, optional | `final` (default): only end-of-turn messages starting with `RAPPORT FINAL` are stored as reports. `all`: every end of turn. Either way, the end-of-turn message of a turn started by a remote instruction is stored on that instruction. |
| `TZ_DISPLAY` | var, optional | Time zone of dates in tool output. Default `Europe/Paris`. |
| `ALLOWED_HOSTNAMES` | var, optional | Custom hostnames accepted by the MCP handler, comma-separated. |

With neither `OWNER_SECRET` nor the GitHub pair, nobody can connect to `/mcp`.

## Endpoints

| Route | Auth | Role |
| --- | --- | --- |
| `POST /hook`, `/hook/idle`, `/hook/permission` | `HOOK_TOKEN` | Hook events. Answer `204` with no body. |
| `POST /pull` | `HOOK_TOKEN` | Channel heartbeat. Body `{project, session_id?, hold?, proto?, ack?, bound?}` (`bound`: the relay polled without a session id until now). Returns `{instructions, verdicts}`. With `hold: true`, or while the pause is set, it only records the heartbeat. See "Confirmed delivery". |
| `POST /permission-request` | `HOOK_TOKEN` | A permission request relayed by the channel. Description and arguments are kept whole up to 40,000 characters each; beyond that, head and tail with an explicit cut marker. The row is deleted when its verdict is handed out. |
| `/mcp` | OAuth access token | The MCP tools, the `task_probe` diagnostic tool and the `tasks/*` methods. |
| `/authorize`, `/callback`, `/oauth/*`, `/.well-known/*` | public | OAuth: consent page, GitHub return, token and registration endpoints, metadata. |

Instructions and verdicts are handed out with a single `UPDATE … RETURNING`, so two concurrent polls cannot
both receive the same row. A channel that announces its `session_id` receives what targets that session plus
what targets its project without a session; a channel that does not only receives the latter.

### bypassPermissions

The Worker keeps the last `permission_mode` seen in a session's hook events. While it is `bypassPermissions`:

- `send_instruction` refuses, whether the session is targeted by id or through its project;
- `/pull` hands nothing over to that session's channel, nor to a channel without a session id while an open
  session of the same project is in that mode. Queued rows stay queued until the mode changes or they expire;
- a `UserPromptSubmit` that carries the tag of an instruction handed to that session and comes with
  `permission_mode: bypassPermissions` does not take the instruction in charge: the instruction is closed as
  refused, with a line in the journal, and the prompt does not put the session to running. This is the session
  switched to that mode while idle. The Worker stops nothing on the machine: the plugin's hook blocks the
  prompt (plugin 2.2.3), an older plugin lets it run, and the outcome says to check the terminal.

No other mode is refused: for `auto` and `acceptEdits`, see the [threat model](../README.md#threat-model).

### Confirmed delivery

A relay that sends `proto: 2` (plugin 2.2.0) confirms in each `/pull` what it received at the previous ones:
`ack: {instructions: [numbers], verdicts: [request ids]}`.

- An instruction handed over and neither confirmed (`acked_at`) nor taken in charge is served again 20 seconds
  later, for as long as it is less than 15 minutes old. The relay never injects the same number twice.
- A verdict stays in the database until the relay confirms it (`permission_requests.delivered_at` dates its
  last hand-over); it is served again the same way, then deleted.
- A relay that sends no `proto` (plugin 2.1.0) is served as before: delivery is confirmation, a verdict is
  deleted when it is handed over, nothing is served twice.

### Quota

- The relay's sign of life is one `INSERT … ON CONFLICT DO UPDATE … WHERE`: it writes only when the stored one
  is older than 25 seconds, or when the relay's project or hold state changed. Ten polls a minute write three
  times at most.
- `status` reads the database a constant number of times (8 at most) whatever the number of sessions. It lists
  the 12 most recent sessions and counts the others. A pending permission request is never hidden by that
  cut: the requests of the sessions that are not listed (older than the twelfth, or without a session line)
  follow the list, in full, from the same read.
- `wait_for_instruction` makes at most 16 queries for its longest wait; every other tool stays under 12.
- What an open session costs while nothing happens: its relay polls every 10 seconds, and a poll with a
  session id is 4 queries for an ordinary session (the mode of the session, the sign of life, the instructions,
the verdicts; fewer for a relay that holds, or a session seen in `bypassPermissions`).
  That is 8,640 polls and about 34,560 queries a day for one relay, of which up to 2,880 write a row (the sign
  of life, two a minute). Ten sessions left open for a day are ten times that: count it against the daily
  limits of your D1 plan. While a permission request waits, its relay polls every 2 seconds, for 15 minutes at
  most, even if you answered at the terminal. A poll that hands something over adds one journal row per item.

### Event ordering

Each hook is a separate request, so a prompt can reach the Worker after the `Stop` of its own turn. The hook
(plugin 2.2.0) stamps each event with `sent_at`, the time on the session's machine. A `UserPromptSubmit` older
than the last `Stop` of the same session does not put it back to running, and a `Stop` older than the last
prompt does not stop it nor close its instruction. Only times of the same session are compared, never with
the Worker's clock. An event without `sent_at` is applied in arrival order, as before.

## Outcome of an instruction

An instruction is queued, handed to a relay, taken in charge (a prompt of the session carries its tag), then
closed. It closes at the first `Stop` of that session, after it was taken, that leaves no background task
running; a `Stop` with background work does not close it. The end-of-turn message is stored on the instruction
whether or not it starts with `RAPPORT FINAL`, whatever `STORE_REPORTS` says; this only happens for turns started
by a remote instruction. Idle confirmation is not awaited: it is a line of the outcome.

Claude Code also submits prompts nobody typed, and `UserPromptSubmit` fires for them: the return of a sub-agent
(`<agent-message …>`) and the end of a background task (`<task-notification>`). One function, `technicalPrompt`
in `src/hooks.ts`, recognises them by the start of the prompt. Such a prompt does not replace the last request
shown by `status`, is not counted as "another prompt typed during the turn", and removes no pending permission
request; when it is all the Worker knows of a session, `status` names it for what it is. The hooks
documentation also lists scheduled tasks (`/loop`) and messages from another session among the prompts that
fire the hook, without any field or documented form that would tell them from typed text: those are still
shown as typed prompts.

| Outcome | When |
| --- | --- |
| closed | the turn that took the instruction ended |
| refused | its prompt reached a session in `bypassPermissions` (see above): never taken in charge |
| interrupted, error, session closed | `Interrupt`, `StopFailure`, `SessionEnd` before the end of the turn |
| probably lost | handed to a relay, not taken in charge 90 seconds later |
| expired | not handed to any relay within 15 minutes |
| relay silent | the session is running and its own relay has been silent for more than 10 minutes |

An instruction handed to the relay of a session that was in the middle of a turn, confirmed by the relay and
never taken in charge, says so in its outcome and in `status` instead of "read at the end of the turn" or
"started without the channel?": Claude Code does not run it, see the [limits](../README.md#limits). The
delivery itself is unchanged; `send_instruction` adds a warning when the session it targets is working.

While the turn runs, a pending permission request of the session is a state of its own: decision awaited.
The last three outcomes are computed from timestamps on every read and are not stored.

Two transports read the same model and render the same text:

- `wait_for_instruction(instruction, max_seconds)` reads the database every 3 seconds, 1 query per read
  (16 for the longest wait, under the 50 queries per invocation of the D1 free plan), and returns as soon as
  the instruction is closed, a permission request waits, a failure is established, or the time is up.
- When the request declares the MCP Tasks extension, `send_instruction` returns a task (`taskId` starting with
  `i-`) instead of a text. `tasks/get` computes `working`, `input_required` (one form question per pending
  permission request, answered through `tasks/update` by the same code as `answer_permission`), `completed`
  (the outcome), `failed` (a failure outcome, as error `-32603` whose message is the outcome) or `cancelled`.
  `tasks/cancel` stops the tracking, never the session. Poll interval 10 seconds, lifetime 24 hours.

`RAPPORT FINAL` is only recognised at the start of the first non-empty line, after formatting characters
(`#`, `*`, `_`, `>`, quotes, spaces). Every line of received content is prefixed with `│`.

## Evidence

The outcome of a closed instruction carries facts the model did not write: the hook of the plugin collects them
on the user's machine at the `Stop` that closes the turn, and attaches them to that event (field `evidence`).

- `send_instruction(…, evidence)` asks for a level: `light` (default), `normal` or `strict`. The level is stored
  on the instruction and handed to the relay in the `/pull` response (`evidence`, absent for `light`).
- The user's machine applies its own ceiling; the evidence gives the requested level, the ceiling and the level
  applied. See the plugin README for what each level holds and how the ceiling is set.
- The Worker checks the shape of what it receives, drops unknown fields, and keeps no file name, command or diff
  when the applied level is `light`, or when it is higher than the requested level or the ceiling.
- The outcome shows the facts before the end-of-turn message, then the file list, the shell commands and the
  diff after it. A diff longer than 20,000 characters is not shown: `evidence(instruction, file)` reads the diff
  of one file.
- "Claim without trace": when the end-of-turn message speaks of passing tests and no test or type-check command
  was logged, or of a commit while the current commit did not move, the outcome says so right under its `Issue` line.
  This is a reading by keywords: it flags, it proves nothing.
- One turn that took several instructions has one evidence report, made at the highest level asked; an
  instruction that asked for less is shown no more than it asked for.
- A hook older than 2.2 attaches nothing: the outcome says that no evidence was received.

## Missions, journal, pause

- **Mission.** `open_mission` records a contract (8,000 characters at most), the one session it targets, a budget
  (6 instructions by default, 20 at most) and a deadline (4 hours by default, 24 at most). `send_instruction`
  with `mission` checks that the mission is open, within its deadline and its budget, forces its session
  (another target is refused), and takes one instruction off the budget in a single SQL statement, after every
  other refusal has had its say. The refusals that existed before (several sessions, `bypassPermissions`) still
  apply. A mission widens nothing else: permission requests are still answered by the user.
- **Journal.** Table `journal`, rows only ever added: instruction sent, instruction handed to a relay,
  permission answered (by the tool or by a task question), verdict handed to a relay, mission opened or closed,
  pause set or lifted. A refused action leaves a row too: "consigne refusée" with its reason (pause, unknown,
  closed or expired mission, mission budget spent, wrong target, session in `bypassPermissions`, hourly
  brake), "mission refusée", "clôture de mission refusée" (already closed, or unknown), and "réponse
  d'autorisation refusée" for an answer that found no pending request (already answered, expired, or the turn
  is over) or that a task question dropped. A call rejected by a tool's input schema (a text too long, a
  malformed id) never reaches the tool and leaves no row; neither does what a relay is not handed during a
  pause. Each row has the time, the target and what the Worker knows about the caller: the OAuth
  identity, the OAuth client, and the MCP client name and version when the request itself announces them
  (marked as self-declared: nothing checks that name). It never
  holds the text of an instruction, a contract or a note: a number and a length. Purged with `RETENTION_DAYS`.
- **Pause.** One row in `settings`. While it is there `/pull` hands nothing (the relay's sign of life is still
  recorded), `send_instruction` refuses, and `status` and `wait_for_instruction` say so on their first line.
  Queued instructions wait, and still expire after 15 minutes. A permission answer given during the pause is
  recorded and held: the tool says so, and it is lost if the pause outlasts the request's 15 minutes.
- **Brake.** 30 instructions per hour for one project at most; the refusal gives the time it reopens.

## MCP Tasks probe

`task_probe(seconds, ask)` tests whether a client can turn a tool call into a background task with the
[MCP Tasks extension](https://modelcontextprotocol.github.io/ext-tasks/specification/2026-07-28/tasks.html)
(`io.modelcontextprotocol/tasks`, protocol revision 2026-07-28). It only waits.

- The server announces `capabilities.extensions["io.modelcontextprotocol/tasks"] = {}` in `server/discover`
  (and in `initialize`).
- A request declares the extension in
  `params._meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"] = {}`.
  Then `tools/call` answers at once with `resultType: "task"` and the task fields (`taskId`, `status`, `ttlMs`,
  `pollIntervalMs`…). Without it, the answer is an ordinary text result that says so and lists what the request
  declared.
- `tasks/get` reports `working` until `seconds` have passed, then `completed` with a text result giving the real
  duration. With `ask`, the task is first `input_required` with one yes/no form question under the key
  `confirm`; it only finishes after `tasks/update` brings the answer, which the result quotes. A question is only
  asked to a request that also declares form elicitation.
- `tasks/cancel` cancels a task that is not finished. An unknown or expired task answers `-32602`; a task method
  called without the extension declared answers `-32021`.
- The server chooses a lifetime of 10 minutes and a poll interval of 5 seconds. A task is one row of `mcp_tasks`,
  read again by every request: nothing is kept in memory, and there are no notifications.

## If a secret leaks

Do the steps in this order, from `worker/`, with the configuration file you deploy with (add `-c <file>` to
each command if it is not the default one).

1. **`HOOK_TOKEN` leaked** (it lets someone forge session states and take queued instructions and verdicts).
   Set the emergency pause first if a claude.ai conversation is at hand (`pause(on: true)`): nothing is handed
   to any relay while you rotate.

   ```sh
   openssl rand -hex 32                 # a new value
   npx wrangler secret put HOOK_TOKEN   # paste it; the Worker restarts with it
   ```

   Then set the same value in the plugin (`/plugin`, passe-plat, option "Hook token") on every machine and
   restart the Claude Code sessions. Until then their hooks and relays get `401` and nothing is delivered.

2. **`OWNER_SECRET` leaked** (it lets someone obtain an access token to `/mcp`).

   ```sh
   openssl rand -base64 32               # a new value, 16 characters at least
   npx wrangler secret put OWNER_SECRET
   ```

   This stops new tokens from being issued with the old secret. Tokens already issued are still valid: do
   step 3.

3. **Invalidate every access and refresh token already issued**, by emptying the OAuth KV namespace. It only
   holds OAuth state (clients, grants, tokens). The counters of failed tries are not there: they are in D1
   (table `owner_tries`).

   ```sh
   npx wrangler kv key list --binding OAUTH_KV --remote > /tmp/oauth-keys.json
   node -e 'const k=require("/tmp/oauth-keys.json").map((x)=>x.name);require("fs").writeFileSync("/tmp/oauth-names.json",JSON.stringify(k))'
   npx wrangler kv bulk delete /tmp/oauth-names.json --binding OAUTH_KV --remote
   ```

   `kv key list` returns a page of keys at a time: repeat the three commands until the list is empty.

4. In claude.ai, disconnect the connector and connect it again with the new owner secret. Lift the pause.

5. Read `journal` for what was done meanwhile: instructions sent, permissions answered, and by which caller.

In GitHub mode there is no owner secret: rotate `GITHUB_CLIENT_SECRET` in the same way, and do steps 3 to 5.

The consent form accepts five wrong owner secrets per address in ten minutes; the next try is refused without
being compared (counter in D1, table `owner_tries`, one window per address). A right secret resets the counter
of its address.

## Data model

`migrations/` holds the schema: `sessions` (one row per session, with its last permission mode), `reports`, `instructions`,
`permission_requests`, `channel_seen` (heartbeats), `mcp_tasks` (tasks of `task_probe`, deleted once expired),
`missions`, `journal`, `settings` (the pause), `owner_tries` (tries of the owner secret: one row per client
address, or per /64 in IPv6, with its count and the end of its ten-minute window; past the limit a try writes
nothing more, so the count stops at six, and the row is deleted by a right secret or by the daily purge once its
window is over). Timestamps are epoch milliseconds.

## Develop and test

```bash
npm run typecheck
npm test            # test/run-all.sh: starts three local instances (8787, 8788, 8789), runs every suite, stops them
```

| Suite | Instance | Covers |
| --- | --- | --- |
| `test/local.test.mjs` | `:8787`, `test/github.vars` | State machine, reports, `/pull`, session targeting, permission relay, `bypassPermissions` refusal, MCP tools. |
| `test/tasks.test.mjs` | same | MCP Tasks extension: discovery, a declaring client through the whole cycle (create, poll, question, answer, end, cancel, expiry), a non-declaring client. |
| `test/outcome.test.mjs` | same | Every outcome of an instruction, the four exits of `wait_for_instruction`, the report marker, the task transport of `send_instruction`. |
| `test/evidence.test.mjs` | same | Evidence: level handed to the relay, storage at closing, rendering at the three levels, both "claim without trace" flags, the `evidence` tool. |
| `test/control.test.mjs` | same | Missions (budget, deadline, target, concurrent sends), journal, pause, hourly brake. |
| `test/delivery.test.mjs` | same | Confirmed delivery (served again without confirmation, nothing after it, a 2.1.0 pull unchanged), event ordering, `status` correctness. |
| `test/quota.test.mjs` | same | Heartbeat writes (ten polls in 60 s, three writes at most), constant query count of `status`, query ceiling of every tool. |
| `test/budget.test.mjs` | same | D1 query ceiling of the longest `wait_for_instruction` (45 s), counted by the Worker (`COUNT_QUERIES=1`, test only). |
| `test/oauth.test.mjs` | same | Full OAuth flow against a fake GitHub on port 9911, allowlist, replay and PKCE refusals. |
| `test/review.test.mjs` | same | Review fixes, one test each: `tools/list` unchanged byte for byte, text that cannot imitate a line of a tool, input limits of the routes, delivery in the middle of a turn, one query per read of `wait_for_instruction`. Also the guard of the suites (local addresses only). |
| `test/review-aged.test.mjs` | same | The review fixes that age rows or set an SQL trigger: the reason given for an instruction delivered in the middle of a turn, the mission budget given back when the insertion fails. |
| `test/owner.test.mjs` | `:8788`, `test/owner.vars` | Owner-secret mode, issuer derived from the request, default report storage. |
| `test/weak.test.mjs` | `:8789`, `test/weak.vars` | Secrets too short (`HOOK_TOKEN` under 32 characters, `OWNER_SECRET` under 16): everything refused. The daily purge, triggered by hand. |

`test/*.vars` hold test-only values. `MCP_TOKEN` there is a static token for `/mcp` that exists for local
tests; do not set it in production. The suites only talk to this machine: a base address read from the
environment (`RELAY_URL`, `OWNER_URL`, `WEAK_URL`) whose host is not `localhost`, `127.0.0.1` or `[::1]` stops
the suite before any request.
