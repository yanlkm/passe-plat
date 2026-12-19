# passe-plat plugin

The Claude Code side of [passe-plat](../README.md). No dependency: it needs only the `node` that runs on your
machine.

## What it contains

| File | Role |
| --- | --- |
| `.claude-plugin/plugin.json` | Manifest: the two options, the relay server, the channel declaration. |
| `hooks/hooks.json` | Session events sent to the Worker. |
| `hooks/forward.mjs` | Posts one hook event to the Worker, with `CLAUDE_PROJECT_DIR` added as `project_dir`. Silent, always exits 0. |
| `server/relay.mjs` | The channel: polls the Worker, injects instructions, relays permission requests. |

## Options

Asked when the plugin is enabled, changed later from `/plugin manage`.

| Option | Meaning |
| --- | --- |
| `relay_url` | URL of your Worker, without `/mcp`. |
| `hook_token` | The Worker's `HOOK_TOKEN`. Sensitive: stored in Claude Code's credential store. |

## Hooks

| Event | Sent to | Notes |
| --- | --- | --- |
| `UserPromptSubmit` | `/hook` | In the background, so a slow network never delays a prompt. A second hook calls the relay's `bind_session` tool with the session id. |
| `Stop`, `StopFailure`, `Interrupt`, `SessionEnd` | `/hook` | In the foreground, 3-second network timeout, so a final report is not lost when the session exits. |
| `Notification` `idle_prompt` | `/hook/idle` | Confirms that a stopped session is really idle. |
| `Notification` `permission_prompt` | `/hook/permission` | Marks the session as waiting for you. |

The hooks are `command` hooks because HTTP hooks cannot read plugin options. Set `PASSE_PLAT_DEBUG=1` in the
environment to see why an event was not delivered.

## The relay

- Declares the `claude/channel` and `claude/channel/permission` capabilities.
- Answers the MCP handshake with a protocol revision before 2026-07-28: Claude Code does not register a
  channel on that revision.
- Knows its project from `CLAUDE_PROJECT_DIR`, and its session once the `UserPromptSubmit` hook has called
  `bind_session`. That tool is visible to Claude but does nothing useful for it.
- Forwards a verdict to Claude Code only for a request id it relayed itself, once.
- Holds every instruction while the session's permission mode is `bypassPermissions` or not known yet. The
  mode comes with `bind_session`, at each prompt.

It only acts as a channel when Claude Code is started with it:

```
claude --dangerously-load-development-channels plugin:passe-plat@passe-plat
```

## Develop

```bash
node --test plugin/test/plugin.test.mjs
claude plugin validate ./plugin
claude --plugin-dir ./plugin        # load from the working tree for one session
```

With `--plugin-dir`, options are read from `pluginConfigs["passe-plat@inline"].options` in a settings file.

## Verified, and not

Verified with Claude Code 2.1.353: the plugin loads, the hooks reach a Worker, the relay connects on the legacy
handshake and receives the session id and the permission mode (`default`, `plan`) from the hook. The
`bypassPermissions` value itself was not exercised with a real session, only in the test suites.

Verified end to end on 2026-12-19 with plugin 2.1.0, in an interactive session started with the channel: an
instruction sent from claude.ai was delivered, its permission request showed up in `status`, and the session
resumed after `answer_permission` without anyone touching the terminal.

Not verified: the same round trip for a `deny`, and two sessions listening on one folder name.
