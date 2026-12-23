# passe-plat

A relay between your local Claude Code sessions and your claude.ai conversations.

From claude.ai you can:

1. **Know whether a Claude Code session has really finished**, and read its final report.
2. **Send an instruction** to a Claude Code session.
3. **Answer a permission request** a session is blocked on.

```
Claude Code ──plugin hooks──▶ Worker (D1) ◀──/mcp (OAuth)── claude.ai connector
      ▲                          ▲
      └── plugin channel ──/pull─┘   every 10 s (2 s while a permission request waits)
```

Everything runs on your own Cloudflare account. There is no shared service.

## Install

Three steps. No shell script, no dotfile to edit. You need a Cloudflare account, and Node and git on the machine
that runs Claude Code (the plugin runs on `node`; the evidence is read from `git`). No minimum Node version is
declared; the CI runs Node 24.

### 1. Deploy the Worker

Use the Deploy to Cloudflare button on [`worker/`](worker/README.md#deploy), or `npm run deploy` from a clone.
It creates the D1 database and the KV namespace on your account and applies the migrations. You are asked for
two secrets; generate each with `openssl rand -hex 32`:

- `HOOK_TOKEN`: shared with the plugin. 32 characters at least: the Worker refuses every hook with a shorter one.
- `OWNER_SECRET`: typed once in your browser when you add the connector. 16 characters at least.

To update a Worker that already has a database, use `npm run deploy`, never a bare `wrangler deploy`: see
[worker/README.md](worker/README.md#deploy).

### 2. Install the Claude Code plugin

```
/plugin install passe-plat --marketplace https://github.com/yanlkm/passe-plat.git
```

When you enable it, Claude Code asks for the Worker URL and the hook token; the token goes to Claude Code's
credential store. From then on every session reports its state. Enable the plugin per project if you only want
some projects relayed.

To also receive instructions and permission requests, start Claude Code with the channel:

```
claude --dangerously-load-development-channels plugin:passe-plat@passe-plat
```

See [Limits](#limits) for why that flag is needed.

### 3. Add the claude.ai connector

In claude.ai, add a custom connector with the URL `https://<your worker>/mcp`. The consent page asks for
`OWNER_SECRET`.

## Tools

| Tool | What it does |
| --- | --- |
| `status(project?)` | Sessions of the last 24 hours, one line each: state, pending permission requests with their id and their arguments in full, scheduled tasks, whether a channel is listening or holding. |
| `last_report(project?, final_only=true, rank=0)` | A report with a header, and a warning when the session is not confirmed finished or has run further turns. |
| `send_instruction(project, text, session?, evidence?, mission?)` | Queues an instruction. Delivered within about 10 seconds when a channel is listening; expires after 15 minutes. Refused for a session in `bypassPermissions`. Says so when the target session is in the middle of a turn: see [Limits](#limits). |
| `answer_permission(request_id, behavior)` | `allow` or `deny` a pending permission request. |
| `wait_for_instruction(instruction, max_seconds=40)` | Waits for the outcome of an instruction, up to 45 seconds: the end-of-turn message when the turn is over, a permission request to decide, a failure (interrupted, error, session closed, refused, probably lost, expired, relay silent), or "still running". Read-only. |
| `evidence(instruction, file?)` | Reads the evidence attached to an outcome: facts collected by the machine at the end of the turn (git state, files changed, shell commands). With `file`, the diff of one file. What exists depends on the level the machine allowed. |
| `open_mission(project, session, contract, max_instructions=6, hours=4, evidence=light)` | Opens a mission: a contract the user validated, one session, a budget of instructions (20 at most) and a deadline (24 hours at most). |
| `close_mission(mission, verdict, note?)` | Closes a mission, `accepted` or `abandoned`. |
| `mission_status(mission)` | The contract, the budget left, the deadline, and the mission's instructions with their state. |
| `journal(project?, limit=50)` | One line per action that changed a state, and one per action that was refused with the reason, with what is known about the caller. Never the text of an instruction. |
| `pause(on, reason?)` | Emergency stop for every project: relays are handed nothing and `send_instruction` refuses, until it is lifted. |

One more tool, `task_probe(seconds, ask)`, is a diagnostic for the MCP Tasks extension: it only waits, and touches
no session. See [worker/README.md](worker/README.md#mcp-tasks-probe).

`send_instruction` and `answer_permission` are declared as write tools, so claude.ai asks you to confirm each
call. Tool names and descriptions are in English; the text the tools return is in French for now.

A project is the last folder of the directory Claude Code was started in (`CLAUDE_PROJECT_DIR`), so a `cd`
during the session does not move it. Instructions are routed **per session**: when
two sessions listen on the same folder name, `send_instruction` refuses to guess and asks for `session`.

## Outcome, evidence, missions

- **Outcome.** Every instruction has one: the turn that took it ended (with its end-of-turn message, whether
  or not it starts with `RAPPORT FINAL`), a permission request waits for your decision, or a failure is
  established (interrupted, error, session closed, refused because the session was in `bypassPermissions` at
  its prompt, probably lost, expired, relay silent).
  `wait_for_instruction` returns it; a client that declares MCP Tasks gets it as a task.
- **Evidence.** With the outcome come facts the model did not write, collected on your machine at the end of
  the turn. `evidence: light` (default) gives counters only; `normal` adds file names, shell commands and the
  diff outside tests; `strict` adds the tests and full commands. Values that look like credentials are masked
  in the commands at every level. Your machine has the last word: the plugin
  options `evidence_ceiling` (default `light`) and `evidence_projects` (`/absolute/project/path=level`) live in
  your user settings, and no file of a project can raise them. See the [plugin README](plugin/README.md#evidence).
- **Mission.** `open_mission` records a contract you validated, one session, a budget and a deadline. Inside
  it the model may send follow-ups that serve the contract; `mission_status` shows where it stands and
  `close_mission` ends it.
- **Journal and pause.** `journal` lists who did what; `pause(on: true)` stops every delivery until you ask to
  lift it.

After a deployment, run the [real trials](docs/essais-reels.md).

## How "finished" is decided

The Worker keeps one row per session and never reports "finished" on a guess.

| Hook event | New state |
| --- | --- |
| `UserPromptSubmit` | running |
| `Stop` with at least one background task not clearly finished | paused, background work listed |
| `Stop` otherwise | stopped, **not confirmed** |
| `Notification` `idle_prompt`, **only after such a `Stop`** | finished, confirmed |
| `Interrupt` / `StopFailure` / `SessionEnd` | interrupted / error / closed |

Only the confirmed state is shown as **TERMINÉ**. A `Stop` that carries no `background_tasks` array, or a task
with an unknown status, is treated as "cannot confirm".

A report is final when the first non-empty line of the end-of-turn message starts with `RAPPORT FINAL` (after formatting characters such as `#`, `*` or `>`); the channel asks Claude to end its
work that way.

## What leaves your machine

All of it goes to your Worker and its D1 database, on your Cloudflare account, and nowhere else.

What travels and what is kept are not the same. A hook sends these fields of its event and no other
(`transcript_path`, for one, stays): `session_id`, `hook_event_name`, `cwd`, `permission_mode`, `prompt`,
`last_assistant_message`, `background_tasks`, `session_crons`, `error`, `notification_type`; and three of its
own: the project folder, the time on your machine, and the evidence when there is some. The prompt is cut on
your machine to its first 500 characters; the passe-plat channel tags it carries (20 at most, of 300
characters at most each) are sent whole, on top of those 500. **The end-of-turn message travels in full with every `Stop`**, whatever it starts with: the Worker
decides what to keep of it. The table says what the Worker keeps.

| Data | When | Kept |
| --- | --- | --- |
| Session id, working directory, state, permission mode, timestamps | every hook event | `RETENTION_DAYS` (default 30) |
| First 500 characters of each prompt, as the hook sent it | `UserPromptSubmit` | same |
| End-of-turn message, up to 200,000 characters | sent with every `Stop`; kept **only when it starts with `RAPPORT FINAL`** (set `STORE_REPORTS=all` to keep every end of turn), and **always for a turn started by a remote instruction**: its end-of-turn message is the outcome of that instruction | same |
| Background task summaries, error text | `Stop`, `StopFailure` | same |
| Permission requests: tool name, description, full argument preview as Claude Code relays it (it masks recognizable credentials) | only with the channel active | deleted when the relay confirms the verdict or at the end of the turn; one day at most |
| Instructions you send, mission contracts and closing notes | `send_instruction`, `open_mission`, `close_mission` | `RETENTION_DAYS` |
| Evidence of a turn started by a remote instruction: counters only by default; file names, shell commands (values that look like credentials masked) and a diff only up to the ceiling you set in the plugin options | the `Stop` that closes that turn | same |
| Tries of the owner secret: the client address (its /64 in IPv6) and a count | each try on the consent page | until a right secret, or the daily purge after its ten-minute window |
| Journal: actions and refusals, numbers, lengths and callers, never a text | every state-changing action, every action a tool refused | same |

A daily cron deletes what is older than the retention. On a repository whose content must not leave your
machine, do not enable the plugin.

## Threat model

What an attacker gets, and what stops them:

- **Reaching `/mcp`** means reading your reports, **sending prompts to your sessions and approving their tool
  calls**. It is behind OAuth 2.1 with PKCE; a token is only issued after the owner check (`OWNER_SECRET`, or a
  GitHub account on an allowlist). The secret is compared in constant time and never accepted as an access token.
  The consent form refuses a sixth try after five wrong secrets from one address in ten minutes; still use a
  long random secret (the Worker ignores one shorter than 16 characters). The Worker README says what to do
  [if a secret leaks](worker/README.md#if-a-secret-leaks).
- **A conversation that sends on its own.** Outside a mission, `send_instruction` is for your explicit request
  only. A mission (`open_mission`) lets the model send follow-ups for a contract you validated, on one session,
  within a budget and a deadline; nothing in it answers a permission request for you. Every state-changing
  action is in the `journal` with its caller, `pause` stops every delivery at once, and a project receives 30
  instructions an hour at most. These are limits on the tools; the text of their descriptions is what holds
  the model to them, so read what a conversation proposes before you confirm a call.
- **Holding `HOOK_TOKEN`** means forging session states and reports, **stealing queued instructions and
  verdicts**, but not sending instructions or answering permission requests. It lives in Claude Code's credential
  store on your machine.
- **Prompt injection through a report.** A report is text written by a session that may have read hostile
  content. The write tools tell the model to act only on your explicit request, and claude.ai asks you to
  confirm each call. Read the request before you confirm, above all for `answer_permission`.
- **A remote instruction is a prompt**, and the permission prompt is the control that remains on your side.
  So nothing is delivered to a session in `bypassPermissions` mode, at four places: `send_instruction` refuses,
  the Worker hands nothing over, the relay holds whatever it would receive, and a hook of the plugin blocks a
  prompt that starts with an instruction tag before the model sees it. The relay also holds while it does not
  know the mode yet. See the gap under [Limits](#limits).
  **`bypassPermissions` is the only mode that is refused.** In `auto` and in `acceptEdits` an instruction is
  delivered and runs without a permission request for whatever that mode lets through (in `acceptEdits`, file
  edits; in `auto`, what Claude Code decides on its own): the control described here is not there. Send
  instructions to a session in one of these modes only if you accept that.
- **A remote `allow` runs a tool on your machine.** The verdict only applies to a request id Claude Code issued
  and this relay forwarded, once. Answering at the terminal first wins.
- **Cloudflare** hosts the data in clear text. This is your account; passe-plat adds no encryption of its own.

## Limits

- **Channels are a research preview** of Claude Code. A channel from your own marketplace needs
  `--dangerously-load-development-channels` at every launch, unless an organization admin lists the plugin in
  `allowedChannelPlugins`. Without the channel, `status` and `last_report` still work; instructions and
  permission answers do not.
- If the plugin's server runs but the session was started without the channel flag, the relay still polls, and
  an instruction it picks up never reaches the session. Nothing can tell the two cases apart at once, but the
  instruction is never taken in charge: after 90 seconds its outcome and `status` say "probably lost".
- Channels are ignored in non-interactive mode (`claude -p`).
- The relay learns its session id and permission mode at the first prompt of a session. Until then it holds:
  **an instruction cannot be the first thing a fresh session receives.** Type one prompt first.
- The permission mode is read at each prompt. A session switched to `bypassPermissions` while idle is only
  seen as such at its next prompt: an instruction that arrives in between is handed to the relay and written to
  the terminal. The plugin's `UserPromptSubmit` hook then blocks that prompt before the model sees it, and the
  Worker closes the instruction as "REFUSÉE" instead of following it. **This block has not been seen in a real
  session yet**, only in the test suites (see the [real trials](docs/essais-reels.md)); a plugin older than
  2.2.3 does not block. Do not switch a listening session to that mode.
- **An instruction that arrives in the middle of a turn is not run.** Claude Code shows it to the model as an
  external message and opens no prompt for it (observed on 2026-12-22); nothing presents it again. passe-plat
  delivers it all the same and says so: `send_instruction` warns when the target session is working, and the
  outcome and `status` say "remise en plein tour". Send it again once the turn is over.
- **Several instructions at once.** Instructions that wait for the same session are handed over in one poll and
  written to the channel one right after the other. Whether Claude Code makes one prompt of them, or the second
  falls into the turn the first one opened (the case above), is not established. Send one, wait for its
  outcome, then send the next.
- A channel that does not announce its session (not this plugin's relay) cannot be matched to a mode. The
  Worker still refuses to hand it anything while an open session of the same folder name is in
  `bypassPermissions`.
- **MCP Tasks on the client side are not proven.** The Worker returns a task for `send_instruction` when the
  request declares the extension, and turns a permission request into a form question; whether claude.ai
  polls it, wakes the conversation and shows the question as a card is one of the
  [real trials](docs/essais-reels.md). Until then, `wait_for_instruction` is the transport to rely on.
  `task_probe` stays as a diagnostic for that trial.
- **Claude Code may alter the text of an instruction when it injects it.** The relay transmits it unchanged
  (a test holds it to that), but an instruction containing an angle-bracket tag has been seen to arrive with a
  backslash added after the opening bracket. Avoid angle-bracket tags in instructions.
- Evidence is collected by the plugin's hooks from git and from the shell commands Claude Code reports. It
  says what the turn changed in the working tree and which commands ran; it does not prove that a test is
  meaningful, and the "claim without trace" flag is a reading by keywords. What it misses or attributes
  wrongly (submodules, a change of branch, another session in the same folder) and what it leaves in `.git`
  are listed in the [plugin README](plugin/README.md#guard-rails).
- One owner per Worker. There is no multi-user mode.

## Repository

| Folder | What it is |
| --- | --- |
| [`worker/`](worker/README.md) | Cloudflare Worker (TypeScript), D1, OAuth. |
| [`plugin/`](plugin/README.md) | Claude Code plugin: hooks, relay channel. No dependency. |
| `.claude-plugin/marketplace.json` | Makes this repository a plugin marketplace. |
| [`docs/`](docs/essais-reels.md) | The real trials: what can only be checked with a real session, a deployed Worker and claude.ai. |
| `verify.sh` | The single verification command: type check and every test suite. |
| `CLAUDE.md` | Rules for Claude Code sessions that work on this repository. |
| `.claude/agents/` | The agents those sessions use: one for the Worker, one for the plugin, one read-only verifier. |

## Tests

```bash
./verify.sh    # everything below, stopping at the first failure

cd worker && npm ci && npm run typecheck && npm test   # starts three local instances itself
node --test "plugin/test/*.test.mjs"                # relay and hook forwarder against a fake Worker
```

## License

[MIT](LICENSE)
