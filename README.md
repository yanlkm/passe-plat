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

Three steps. No shell script, no dotfile to edit.

### 1. Deploy the Worker

Use the Deploy to Cloudflare button on [`worker/`](worker/README.md#deploy), or `npm run deploy` from a clone.
It creates the D1 database and the KV namespace on your account and applies the migrations. You are asked for
two secrets; generate each with `openssl rand -hex 32`:

- `HOOK_TOKEN`: shared with the plugin.
- `OWNER_SECRET`: typed once in your browser when you add the connector.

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
| `send_instruction(project, text, session?)` | Queues an instruction. Delivered within about 10 seconds when a channel is listening; expires after 15 minutes. Refused for a session in `bypassPermissions`. |
| `answer_permission(request_id, behavior)` | `allow` or `deny` a pending permission request. |

`send_instruction` and `answer_permission` are declared as write tools, so claude.ai asks you to confirm each
call. Tool names and descriptions are in English; the text the tools return is in French for now.

A project is the last folder of the directory Claude Code was started in (`CLAUDE_PROJECT_DIR`), so a `cd`
during the session does not move it. Instructions are routed **per session**: when
two sessions listen on the same folder name, `send_instruction` refuses to guess and asks for `session`.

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

A report is final when the end-of-turn message contains `RAPPORT FINAL`; the channel asks Claude to end its
work that way.

## What leaves your machine

All of it goes to your Worker and its D1 database, on your Cloudflare account, and nowhere else.

| Data | When | Kept |
| --- | --- | --- |
| Session id, working directory, state, permission mode, timestamps | every hook event | `RETENTION_DAYS` (default 30) |
| First 500 characters of each prompt | `UserPromptSubmit` | same |
| End-of-turn message, up to 200,000 characters | `Stop`, **only when it contains `RAPPORT FINAL`** (set `STORE_REPORTS=all` to keep every end of turn) | same |
| Background task summaries, error text | `Stop`, `StopFailure` | same |
| Permission requests: tool name, description, full argument preview as Claude Code relays it (it masks recognizable credentials) | only with the channel active | deleted when the verdict is delivered or at the end of the turn; one day at most |
| Instructions you send | `send_instruction` | same |

A daily cron deletes what is older than the retention. On a repository whose content must not leave your
machine, do not enable the plugin.

## Threat model

What an attacker gets, and what stops them:

- **Reaching `/mcp`** means reading your reports, **sending prompts to your sessions and approving their tool
  calls**. It is behind OAuth 2.1 with PKCE; a token is only issued after the owner check (`OWNER_SECRET`, or a
  GitHub account on an allowlist). The secret is compared in constant time and never accepted as an access token.
  There is no rate limit on the consent form: use a long random secret (the Worker ignores one shorter than 16
  characters).
- **Holding `HOOK_TOKEN`** means forging session states and reports, **stealing queued instructions and
  verdicts**, but not sending instructions or answering permission requests. It lives in Claude Code's credential
  store on your machine.
- **Prompt injection through a report.** A report is text written by a session that may have read hostile
  content. The write tools tell the model to act only on your explicit request, and claude.ai asks you to
  confirm each call. Read the request before you confirm, above all for `answer_permission`.
- **A remote instruction is a prompt**, and the permission prompt is the control that remains on your side.
  So nothing is delivered to a session in `bypassPermissions` mode, at three places: `send_instruction` refuses,
  the Worker hands nothing over, and the relay holds whatever it would receive. The relay also holds while it
  does not know the mode yet. See the gap under [Limits](#limits).
- **A remote `allow` runs a tool on your machine.** The verdict only applies to a request id Claude Code issued
  and this relay forwarded, once. Answering at the terminal first wins.
- **Cloudflare** hosts the data in clear text. This is your account; passe-plat adds no encryption of its own.

## Limits

- **Channels are a research preview** of Claude Code. A channel from your own marketplace needs
  `--dangerously-load-development-channels` at every launch, unless an organization admin lists the plugin in
  `allowedChannelPlugins`. Without the channel, `status` and `last_report` still work; instructions and
  permission answers do not.
- If the plugin's server runs but the session was started without the channel flag, the relay still polls, and
  an instruction it picks up is lost. `status` cannot tell the two cases apart.
- Channels are ignored in non-interactive mode (`claude -p`).
- The relay learns its session id and permission mode at the first prompt of a session. Until then it holds:
  **an instruction cannot be the first thing a fresh session receives.** Type one prompt first.
- The permission mode is read at each prompt. A session switched to `bypassPermissions` while idle is only
  seen as such at its next prompt: an instruction that arrives in between is delivered. Do not switch a
  listening session to that mode.
- A channel that does not announce its session (not this plugin's relay) cannot be matched to a mode. The
  Worker still refuses to hand it anything while an open session of the same folder name is in
  `bypassPermissions`.
- One owner per Worker. There is no multi-user mode.

## Repository

| Folder | What it is |
| --- | --- |
| [`worker/`](worker/README.md) | Cloudflare Worker (TypeScript), D1, OAuth. |
| [`plugin/`](plugin/README.md) | Claude Code plugin: hooks, relay channel. No dependency. |
| `.claude-plugin/marketplace.json` | Makes this repository a plugin marketplace. |

## Tests

```bash
cd worker && npm ci && npm run typecheck && npm test   # starts two local instances itself
node --test plugin/test/plugin.test.mjs                # relay and hook forwarder against a fake Worker
```

## License

[MIT](LICENSE)
