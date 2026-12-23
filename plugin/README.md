# passe-plat plugin

The Claude Code side of [passe-plat](../README.md). No dependency: it needs only the `node` that runs on your
machine, and `git` for the evidence (without it the evidence says so and nothing else changes).

## What it contains

| File | Role |
| --- | --- |
| `.claude-plugin/plugin.json` | Manifest: the options, the relay server, the channel declaration. |
| `hooks/hooks.json` | Session events sent to the Worker, and the local log of shell commands. |
| `hooks/forward.mjs` | Posts one hook event to the Worker: only the fields the Worker reads, the prompt cut to its first 500 characters (its channel tags kept whole), with `CLAUDE_PROJECT_DIR` added as `project_dir` and the time the hook read it as `sent_at`. Sends to the address of the `relay_url` option, checked against your user settings file. Attaches the evidence to the `Stop` that closes a turn started by a remote instruction, and sends a `Stop` again when it did not get through. Silent, always exits 0. |
| `hooks/turn-start.mjs` | Marks the start of a turn started by a remote instruction and takes its starting point, before the model acts. Exits at once for any other session. Sends nothing. Blocks one prompt, the only thing this plugin ever blocks: a prompt that starts with an instruction tag while the session is in `bypassPermissions`. |
| `hooks/command-log.mjs` | Appends one line per shell command to a local file, only while a remote instruction is recorded for the session. Sends nothing. |
| `lib/evidence.mjs` | Evidence: levels and ceilings, guard rails, git snapshots, the record of a turn. |
| `lib/endpoint.mjs` | Where the plugin sends: the Worker address, checked against your user settings file. |
| `lib/delivery.mjs` | Confirmed delivery: the memory of the instruction numbers already injected. |
| `server/relay.mjs` | The channel: polls the Worker, injects instructions, confirms what it received, relays permission requests, records the starting point of the evidence. |

## Options

Asked when the plugin is enabled, changed later from `/plugin manage`.

| Option | Meaning |
| --- | --- |
| `relay_url` | URL of your Worker, without `/mcp`. `https` is required; `http` is accepted for `localhost`, `127.0.0.1` and `[::1]` only. When your user settings file (`~/.claude/settings.json`, `pluginConfigs`) gives a `relay_url` for this plugin, the hooks and the relay send there and nowhere else, whatever the environment says: a project's settings can set environment variables, they cannot redirect the plugin. |
| `hook_token` | The Worker's `HOOK_TOKEN`. Sensitive: stored in Claude Code's credential store. |
| `evidence_ceiling` | The most a remote instruction may get back as evidence: `light` (default), `normal` or `strict`. See [Evidence](#evidence). |
| `evidence_projects` | Entries `<absolute project path>=<level>`: another ceiling for one project, higher or lower. |

## Hooks

| Event | Sent to | Notes |
| --- | --- | --- |
| `UserPromptSubmit` | `/hook` | In the background, so a slow network never delays a prompt. A second hook calls the relay's `bind_session` tool with the session id and the permission mode. A third one, `turn-start.mjs`, runs in the foreground and sends nothing: it exits at once unless a remote instruction is recorded for the session, and then takes at most 3 seconds. It also blocks a prompt that starts with an instruction tag while the session is in `bypassPermissions`: the reason it gives Claude Code is one fixed sentence, and the model sees nothing. |
| `Stop` | `/hook` | In the foreground, so a final report is not lost when the session exits. It may first spend up to 3 seconds collecting evidence. A `Stop` that gets no answer, or a 5xx, is sent again with the same body: up to three attempts of 3 seconds at most each, none starting or lasting past 8.5 seconds after the hook started (Claude Code stops the hook at 10). A 4xx is not sent again. **While the Worker does not answer, the end of the turn waits for that: up to about 8.5 seconds.** |
| `StopFailure`, `Interrupt`, `SessionEnd` | `/hook` | In the foreground, one attempt: 3-second network timeout, 1.2 seconds for `SessionEnd`. |
| `PostToolUse`, `PostToolUseFailure` (`Bash`) | nowhere | In the foreground, a few tens of milliseconds: the line of a command is written before the model goes on, so the last command of a turn is in the log when `Stop` reads it. Logs the command locally while a remote instruction is recorded for the session; writes nothing otherwise. |
| `Notification` `idle_prompt` | `/hook/idle` | Confirms that a stopped session is really idle. |
| `Notification` `permission_prompt` | `/hook/permission` | Marks the session as waiting for you. |

Every event that is forwarded carries one more top-level field, `sent_at`: this machine's clock, in
milliseconds, when the hook had read its input. Hooks run in separate processes and some in the background, so
two events of one session can reach the Worker in the wrong order; `sent_at` is what lets it sort them. A
Worker that does not know the field ignores it.

The hooks are `command` hooks because HTTP hooks cannot read plugin options. They take the address and the token
from the plugin options and from nothing else; the relay gets the same two values from the manifest. Set
`PASSE_PLAT_DEBUG=1` in the environment to see why an event was not delivered.

## The relay

- Declares the `claude/channel` and `claude/channel/permission` capabilities.
- Answers the MCP handshake with a protocol revision before 2026-07-28: Claude Code does not register a
  channel on that revision.
- Knows its project from `CLAUDE_PROJECT_DIR`, and its session once the `UserPromptSubmit` hook has called
  `bind_session`. That tool is visible to Claude but does nothing useful for it.
- Forwards a verdict to Claude Code only for a request id it relayed itself, once. A request whose relay got
  no clear answer from the Worker (a timeout, a cut connection, a 5xx) counts as relayed, since the Worker may
  have recorded it: its verdict is passed on too. Only a request the Worker refused with a 4xx is forgotten.
- Holds every instruction while the session's permission mode is `bypassPermissions` or not known yet. The
  mode comes with `bind_session`, at each prompt. This is one of four locks on that mode: `send_instruction`
  refuses, the Worker hands nothing over, the relay holds, and the `turn-start.mjs` hook blocks the prompt of
  an instruction that got through because the session changed mode while idle. No other mode is held back:
  see the [threat model](../README.md#threat-model) for `auto` and `acceptEdits`.

It only acts as a channel when Claude Code is started with it:

```
claude --dangerously-load-development-channels plugin:passe-plat@passe-plat
```

### Confirmed delivery

An instruction or a verdict that the Worker hands over is not lost if the relay dies, or the answer is cut,
before it reaches the session.

- Every `POST /pull` carries `"proto": 2` and `"ack": { "instructions": [12, 13], "verdicts": ["abcde"] }`:
  what the relay received in earlier answers and has not confirmed yet (the arrays may be empty). An item
  leaves the list once a pull that carried it was answered with HTTP 200; a pull that fails keeps it.
- After a pull that brought something, the relay pulls again at once, so the confirmation does not wait for
  the next tick: once per tick, again only while each of these pulls brings something new, five in a row at
  most.
- A Worker that speaks this protocol serves again what it delivered and did not see confirmed. So the relay
  remembers the instruction numbers it has injected, for 30 minutes, in memory and in the plugin's data folder
  (`CLAUDE_PLUGIN_DATA`, folder `delivery/`, one small file per session, or per project while the session is
  not known; never in the project). A number served again is confirmed again and **not** injected again, after
  a restart of the relay too. A number is remembered only once its channel notification is written.
- Everything received is confirmed, including a verdict the relay does not pass on (a request id it did not
  relay itself). A verdict is passed on once, however many times it is served.
- One exception: an instruction handed over while the relay holds (which a Worker that honours `hold` never
  does) is neither injected nor confirmed, since it did not reach the session.

An older Worker ignores `proto` and `ack`: delivery there is final, nothing is served again, and the relay
behaves as before. What the Worker handed to a 2.1.0 relay counts as confirmed at delivery and is never served
again: a relay restarted on 2.2.0 cannot inject it twice, and something a 2.1.0 relay received just before it
died is lost, as before.

The first pull that carries a session id after pulls without one also carries `bound: true`: the Worker then
drops the sign of life it kept under the project alone, so `status` does not list the relay twice.

### Limits

- **Angle-bracket tags.** The relay transmits the text of an instruction unchanged: what the Worker hands
  over is the `content` of the channel notification, character for character. Claude Code itself may alter
  such text when it injects it into the session: an instruction containing an angle-bracket tag has been
  observed to arrive with a backslash added after the opening bracket. Write instructions without
  angle-bracket tags.
- The memory of injected numbers is kept per session. The same number served to two different sessions is
  injected in both; it is the Worker that decides which session an instruction goes to.
- The time in `sent_at` is this machine's clock. Events from two machines are not comparable by it.
- An instruction injected in the middle of a turn is not run by Claude Code, and several injected at once may
  meet the same fate: see the [limits of passe-plat](../README.md#limits).

## Evidence

When a turn was started by an instruction sent from claude.ai, the `Stop` event that closes it carries an
`evidence` field: facts the model did not write, so that the sender can judge the result on something else
than the report. A session that received no remote instruction sends no `evidence` field.

How it is built:

1. When the relay injects an instruction, it records the current commit and a git tree of the whole working
   directory (tracked and untracked files; git-ignored files stay out).
2. When the prompt of that instruction is submitted, a synchronous hook stamps the start of the turn and takes
   the tree again, because the instruction may have waited behind a running turn. The model only starts once
   this is done, so nothing the turn edits can slip into the starting point. If that second tree is not ready
   within 3 seconds, the one taken at injection is kept and the evidence carries `"baseline": "injection"`:
   it then also covers what changed between the injection and the start of the turn.
3. During the turn, each shell command is appended to a local log with its exit code.
4. At the `Stop` that closes the turn (no background task still running), a second tree is taken and compared
   with the first. The difference is what the turn changed, and nothing else: modifications that were already
   there are not in it, and it is the same whether the turn committed or not. The record and the log stay on
   the disk until the Worker answered that `Stop` with a 2xx or the hook gave up sending it, and are deleted
   then: evidence that was never received is not kept for a later try. `Interrupt`, `StopFailure` and
   `SessionEnd` delete them without sending anything; a record older than 24 hours is deleted too.

The relay and the hooks are separate processes, and they must find the same record. Both look for it by one
rule (`paths` in `lib/evidence.mjs`): the folder of `CLAUDE_PLUGIN_DATA` when it is usable and the record is
there; else a shared folder under the home folder (`~/.claude/plugins/data/passe-plat-local`); else the folder
named by a small pointer file the writer leaves in that shared folder. So a side that gets no
`CLAUDE_PLUGIN_DATA`, an unresolved `${…}` text, or another folder than the other side still meets it. The relay
says on stderr, once, when it has no usable `CLAUDE_PLUGIN_DATA`.

If the prompt of an instruction arrives and no starting point was recorded for it at all, the turn is not
silent: its `Stop` carries evidence with `"git": "error"` and a `git_note` that says no starting point is
recorded (the relay wrote none, or it was deleted since, by an interrupted turn for instance), and still
counts the shell commands. Only a prompt that starts with the channel tag does this;
a prompt you type that quotes a tag does not.

Evidence only ever covers a turn started by a remote instruction. If you type a prompt while such a turn is
still recorded as open (its `Stop` waited for a background task, or the session was resumed after a crash),
that turn's record and log are deleted and nothing is sent for it: what you do in your own turn stays here.
A prompt nobody typed does not do that: the return of a sub-agent and the notice that a background task ended
arrive as prompts in the middle of a turn, and the evidence stays open until the `Stop` that closes the turn.
`technicalPrompt` in `lib/evidence.mjs` is the one place that recognises them.

When one turn carries several instructions, there is one evidence object, at the highest level they asked
for (within your ceiling), with the level each instruction asked for (`requested_by`).

### What leaves the machine

The sender asks for a level with each instruction; your ceiling decides. The level applied is the lower of
the two, and an unknown value means `light`.

| Level | Sent with the `Stop` event |
| --- | --- |
| `light` (default) | Counters only: instruction numbers, the levels, branch name, commit before and after, number of commits, files changed, lines added and deleted, duration, number of shell commands and of failed ones, whether a test or type-check command ran. No file name, no command, no content. |
| `normal` | Adds the name of every changed file with its counters, the diff of the files that are not tests (60,000 characters at most), and the shell commands, each cut to 200 characters, with their exit codes. |
| `strict` | The diff also covers test files (150,000 characters at most) and the commands are sent in full. |

In the commands, a value that looks like a credential is replaced by `***`, at `normal` and at `strict`, and in
the local log too: what follows `Bearer`, `Basic`, `Token` or `Digest` in an `Authorization` header (a bare
value with no such scheme is not masked), or `Bearer` anywhere when a token of 16 characters or more follows
it; the value of a long option whose name ends in `password`, `passwd`, `passphrase`, `pass`, `token`,
`secret`, `credential`, `apikey` or `api-key` (`--token-file` and `--password-stdin` are left alone); the whole
value of a `NAME=value` whose name holds `KEY`, `TOKEN`, `SECRET` or `PASS` (so `KEYBOARD=fr` is masked too);
and the password of a `scheme://user:password@host` address.

A diff longer than the cap is cut file by file, so that no file disappears whole: each file that is cut keeps
its beginning and its end, with one line in its middle that says how many characters were cut. The longest
files are cut first, so a short one stays whole. Test files give way first, down to about 600 characters each;
the other files are only cut when that is not enough. When there are too many files for each to keep that
much, the whole diff gets one cut in its middle, as before.

### The two options

| Option | Value |
| --- | --- |
| `evidence_ceiling` | `light`, `normal` or `strict`. The general ceiling. Default `light`. |
| `evidence_projects` | A list of `<absolute project path>=<level>`. For the project whose folder is exactly that path (resolved, symbolic links followed), this level replaces the general ceiling, whether higher or lower. An entry that is not an absolute path followed by a known level is ignored. |

Both are plugin options: Claude Code stores them in your **user** settings (`~/.claude/settings.json`, under
`pluginConfigs`) and hands them to the hooks as environment variables.

A repository must not be able to raise its own ceiling, and a project's settings can set environment
variables. So the ceiling in force is the **lower** of two readings: the options Claude Code hands to the
hook, and what the plugin reads itself in your user settings file, `.claude/settings.json` in your home
folder (`pluginConfigs`, the entries named `passe-plat` or `passe-plat@…`; if several set an evidence option,
the lowest). The home folder is the one of your account in the system's user database: `HOME`,
`CLAUDE_CONFIG_DIR` and every other environment variable are ignored for this. If the file is missing,
unreadable or has no such entry, the ceiling is `light`. No file of the project is ever read to decide the
level.

Consequence: with a custom `CLAUDE_CONFIG_DIR`, the options are not in that file and the ceiling stays
`light`, unless you also write them in `~/.claude/settings.json`.

To allow `strict` for one project and keep `light` everywhere else, add the entry from `/plugin manage`
(option "Evidence ceiling per project"), or in `~/.claude/settings.json`:

```json
{
  "pluginConfigs": {
    "passe-plat@passe-plat": {
      "options": {
        "evidence_ceiling": "light",
        "evidence_projects": ["/home/me/work/my-project=strict"]
      }
    }
  }
}
```

### Guard rails

- **Secrets never leave.** A file whose path looks like a secret or a production configuration is never in
  a diff, at any level. The names are in `SECRET_NAMES` and `SECRET_PATHS` (`lib/evidence.mjs`), by families:
  - environment files: `.env`, `.env.*`, `.envrc`, any name ending in `.env` (`prod.env`, `config/app.env`);
  - keys, certificates and key stores: `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.crt`, `*.jks`, `*.gpg`, `*.kdbx`
    and the like, `id_rsa` / `id_dsa` / `id_ecdsa` / `id_ed25519`, `*.token`, `*.keytab`, `*.ovpn`;
  - variables of a deployment: `*.vars`, `.dev.vars*`, `vars.yml`, everything under `group_vars/` and
    `host_vars/`, `*.tfvars`, `*.tfstate`;
  - credential files of tools: `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`, `.htpasswd`, `.pgpass`,
    `.my.cnf`, `.vault-token`, `kubeconfig`, `.kube/config`, `.docker/config.json`, and everything under
    `.aws/`, `.ssh/`, `.gnupg/`, `.azure/`, `.config/gcloud/` and `.config/gh/`;
  - service accounts and local settings: `service-account*.json`, `*-adminsdk-*.json`, `.mcp.json`,
    `settings.local.json`, `local.settings.json`;
  - data files named for what they hold: `auth`, `token(s)`, `password(s)`, `passwd`, `api-key(s)`, alone or
    with a data extension (`tokens.json`, `passwords.txt`; not `auth.ts`, which is code);
  - any path containing `secret`, `credential` or `production`, and any path with `prod` as a word between
    `.`, `_`, `-` or `/` (`config/prod.yaml`, `application-prod.properties`, `wrangler.prod.toml`; not
    `product.ts`).

  From `normal`, the evidence gives their
  number and their names with a flag; their content is never read into a diff.
- **Binary files** are counted and, from `normal`, named with a flag. No content.
- **Three seconds.** The collection at `Stop` has a budget of 3 seconds. Past it, what was collected is sent
  with `timed_out`, and the event goes out as usual. `PASSE_PLAT_EVIDENCE_BUDGET_MS` can lower that budget,
  never raise it.
- **Never in the way.** Whatever fails (no git, not a repository, an unreadable record, a Worker that refuses
  the larger body), the `Stop` event is still forwarded, without evidence if need be, and the hook exits 0.
  Without git or outside a repository the evidence says so and still carries the command facts.
- **The command log is local.** It lives in the plugin's data folder (`CLAUDE_PLUGIN_DATA`, or the shared
  folder under the home folder, as said above), never in the project, exists only while a remote instruction
  is recorded for the session, and is deleted with the record.

Known limits:

- The guard rails go by file names and by the forms of a command listed above. A secret pasted in an ordinary
  source file is sent like the rest from level `normal`; so is one typed in a command in another form (a bare
  argument, `-u user:password`, a short option). Keep the ceiling at `light` where that may happen.
- A command still running when the turn stops (started with `run_in_background`) is logged when it is
  launched, without an exit code: the log says it ran, not how it ended.
- `checks_run` reads which program each command would run (after `cd x &&`, `env A=b`, `npx`, `timeout` and
  the like), not the words of the line: `echo vitest`, `cat verify.sh` or `grep test` no longer satisfy it. It
  knows the usual test runners and type checkers, `node --test`, a package script or a `make` target named for
  a test or a check (`npm test`, `npm run typecheck`, `make check`), and a script file named so (`verify.sh`,
  `run-all.sh`, `test.sh`). A suite started by a script with a name of its own (`./ci.sh`, `npm run validate`)
  is not seen. It is still a reading of names, not a proof that anything was tested.
- **Submodules and nested repositories.** What a turn changes inside a submodule, or inside another repository
  cloned in the project, is not in the evidence: only the commit the submodule points to is compared. Changes
  left uncommitted there count as nothing; a commit there counts as one file, one line each way, no content.
- **Commits after a change of branch.** The number of commits is what separates the commit before the turn
  from the commit after it. A turn that runs `git checkout` to another branch, or `git pull`, has every commit
  of that gap counted as its own, and every file of that gap as changed by the turn.
- **Another writer in the same folder.** The trees are those of the working directory: what another session,
  or you, change in it during the turn is in the evidence of the turn.

### What it does to the repository

The trees are built with `git add -A` and `git write-tree` in a **temporary index** (`GIT_INDEX_FILE`, a copy
of the real one in the system's temporary folder, deleted afterwards). The real index, the staging area and
the working tree are never touched, and no ref is created. `git add` and `write-tree` do add objects (blobs and
trees) to the repository's object store; nothing refers to them, and `git gc` removes them in time (by
default, not before they are two weeks old).

This happens at every remote instruction, at `light` too, and for every file that is modified or untracked and
not git-ignored. So the content of a secret file you forgot to ignore is copied into `.git/objects`: its name
keeps it out of the diff, but the copy stays in the repository until `git gc` prunes it, even after you delete
the file, and an archive of the folder takes it along. Nothing of it is sent. Git-ignore such files.

Two other leftovers, on this machine only: a session killed in the middle of a remote turn leaves its record
and its command log in the plugin's data folder until the next instruction received on the machine sweeps
what is older than 24 hours; and a hook killed at its timeout may leave a `passe-plat-index-*` folder (a copy
of the index: file names) in the system's temporary folder.

## Develop

```bash
node --test "plugin/test/*.test.mjs"
claude plugin validate ./plugin
claude --plugin-dir ./plugin        # load from the working tree for one session
```

With `--plugin-dir`, options are read from `pluginConfigs["passe-plat@inline"].options` in a settings file.

Your user settings file may then hold several entries of this plugin (`passe-plat@passe-plat` for the
installed one, `passe-plat@inline` for the working tree). The plugin reads them all, without knowing which one
Claude Code loaded:

- `relay_url`: the address Claude Code hands over is used when one of the entries gives it; otherwise the first
  `relay_url` of the file is. To develop against a local Worker, write `http://localhost:8787` in the
  `passe-plat@inline` entry of your user settings file; an address given only by the environment or by a
  project's settings is not used as soon as the file gives one.
- `evidence_ceiling` and `evidence_projects`: the lowest of the entries that set one.

## Verified, and not

The manifest asks for Claude Code 2.1.353 at least. What Claude Code hands to the relay and to the hooks was
observed with 2.1.355, and the test suites play it as observed: the plugin loads, the hooks reach a Worker, the
relay connects on the legacy handshake and receives the session id and the permission mode from the hook.

Verified end to end on 2026-12-19 with plugin 2.1.0, in an interactive session started with the channel: an
instruction sent from claude.ai was delivered, its permission request showed up in `status`, and the session
resumed after `answer_permission` without anyone touching the terminal.

Verified with real sessions on 2026-12-22, with plugin 2.2.2: evidence at `light` and at `strict` with a real
diff, an untracked file included; a local ceiling lower than the request; a permission request denied, then
another one allowed, with `answer_permission`, the dialog of the terminal closing by itself; the pause; a
mission with its budget spent; two sessions listening on one folder name; the refusal of a session in
`bypassPermissions`; the journal; the wake-up by a task. The
[real trials](../docs/essais-reels.md) say which trial each one is.

Not verified with a real session: anything that 2.2.3 adds (the hook that blocks an instruction in
`bypassPermissions`, the wording for an instruction received in the middle of a turn, the `Stop` sent again,
the masking of commands, the address checked against the settings file), which only the test suites cover;
evidence at `normal` alone; the deadline of a mission; a 2.1.0 relay replaced by the current version.
