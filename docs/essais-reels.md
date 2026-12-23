# Real trials

The test suites run against local instances and fake peers. This page lists what can only be checked with a real
Claude Code session, the deployed Worker and the claude.ai connector. Run them after a deployment, in this order,
and tick each box when the expected result is seen. A trial that fails is a bug report: note the instruction
number, the time, and what `status`, `wait_for_instruction` and `journal` said.

Where things stand: the boxes ticked below were seen with real sessions on 2026-12-22, with plugin 2.2.2, so
before what 2.2.3 changes. Not played yet: trials 4, 5 and 7; evidence at `normal` alone (part of trial 8);
trial 12; and trials 13, 14 and 15, which cover what 2.2.3 adds. The deadline of a mission has not been played
either, and no trial is written for it here. The journal has no trial of its own: it is read in trials 1, 10
and 11, and was seen there.

## Before starting

- [ ] The Worker is deployed with its migrations (`npm run deploy` in `worker/` applies them first).
- [ ] The plugin is at 2.2.3 on the machine (`/plugin`), and every Claude Code session was restarted since.
- [ ] Sessions are started with the channel launch option given in the plugin README.
- [ ] The claude.ai connector was disconnected and connected again, so that it lists the new tools
      (`wait_for_instruction`, `evidence`, `open_mission`, `close_mission`, `mission_status`, `journal`, `pause`).
- [ ] The plugin options are set as wanted: `evidence_ceiling`, and `evidence_projects` for the projects that
      may give more than the general ceiling.

## Trials

Each trial gives the gesture, then what must be seen.

### 0. Evidence reaches the outcome

- Gesture: send an instruction at the default level to a session restarted since the update, let it run one
  shell command, and read its outcome with `wait_for_instruction`.
- Expected: the outcome has the block of facts collected by the machine, with a "Git : branche …" line and the
  count of shell commands. It must not say "Aucune preuve reçue", nor "no starting point is recorded".
  This is the trial that tells whether the relay and the hooks of the real installation meet: the automated
  tests cannot see what Claude Code really hands to each of them.
- [x] Seen on 2026-12-22 (plugin 2.2.2)

### 1. Permission refused from claude.ai

- Gesture: send an instruction that needs a shell command the session must ask for. When `wait_for_instruction`
  returns the request, answer `deny` with `answer_permission`.
- Expected: the request shows the tool, the description and the arguments in full. After the answer the session
  does not run the command and says so in its end-of-turn message; the outcome closes; `journal` has one line
  "autorisation répondue" (by the tool) and one "verdict remis au relais".
- [x] Seen on 2026-12-22. A request allowed the same way was seen too: the session went on and the dialog of the
      terminal closed by itself

### 2. Two sessions on the same folder

- Gesture: open two sessions in the same project folder, type one prompt in each, then call `status` and send an
  instruction without `session`, then with the id of one of them.
- Expected: `status` shows two lines, each with its own channel, none twice. Without `session` the instruction
  is refused and the two ids are listed. With `session`, only that session receives it.
- [x] Seen on 2026-12-22

### 3. Session in bypassPermissions

- Gesture: put a session in `bypassPermissions`, call `status`, send it an instruction.
- Expected: `status` says the session is in `bypassPermissions` and that nothing is delivered to it; the
  instruction is refused. Back in another mode, a new instruction is delivered.
- [x] Seen on 2026-12-22

### 4. Session without the channel

- Gesture: start a session without the channel launch option, type a prompt, send it an instruction, and call
  `wait_for_instruction`.
- Expected: nothing is injected in the session. The plugin's relay still runs and polls, so `status` may say
  a channel is listening and the instruction is handed to it; it is never taken in charge, and after 90 seconds
  `wait_for_instruction` and `status` say "probablement perdue (session lancée sans le canal ?)". If the relay
  does not run at all, `status` says no channel is listening and the instruction expires after 15 minutes.
- [ ] Seen

### 5. Fresh session

- Gesture: start a session with the channel and type nothing. Call `status`, send an instruction, then type a
  first prompt in the session.
- Expected: before the first prompt the relay is listed once, as holding instructions. After the first prompt
  the instruction is delivered, and during the following minute the relay never appears twice in `status`.
- [ ] Seen

### 6. Background task and wake-up of the conversation

- Gesture: send an instruction that starts a long background command and ends its turn before the command
  ends. Call `wait_for_instruction` repeatedly.
- Expected: the first end of turn does not close the instruction: its state is "EN PAUSE — travail
  d'arrière-plan". When the background task ends and the session finishes the following turn, the outcome
  closes with that last message. If the client supports MCP Tasks, the conversation is woken without a new call.
  While the second turn runs, `status` still shows the instruction as the last request, not the task
  notification, and the outcome has no "autre(s) prompt(s) tapé(s)" warning. If the background command was the
  test run, the outcome says "commande de test ou de typage lancée : oui" and has no "AFFIRMATION SANS TRACE".
- [x] Seen on 2026-12-22 (the wake-up by the task)

### 7. Permission question shown as a card

- Gesture: with a client that declares the MCP Tasks extension and form elicitation, send an instruction that
  triggers a permission request.
- Expected: the task goes to `input_required` and the client shows a card with the tool, the description, the
  arguments in full and the choice allow or deny. The answer reaches the session; `journal` says it came "par la
  question d'une tâche". If the client shows no card, note it: this is the client-side limit named in the
  README, and `answer_permission` remains the way.
- [ ] Seen

### 8. Outcome with evidence at the three levels

- Gesture: on a project whose ceiling is `strict`, send three instructions that each change a file, run a test
  command and commit, with `evidence` set to `light`, `normal`, then `strict`.
- Expected: `light` gives the counters only (branch, commits, files, lines, commands, whether a test command
  ran), no file name and no command. `normal` adds the file list, the shell commands cut to 200 characters and
  the diff without the test files. `strict` adds the test files to the diff and the commands in full. A file
  named like a secret and a binary file are counted and never shown. The numbers match `git log` and
  `git diff` on the machine.
- [x] `light` and `strict` seen on 2026-12-22 (plugin 2.2.2), with a real diff, an untracked file included
- [ ] `normal` seen

### 9. Local ceiling lower than the request

- Gesture: on a project left at the default ceiling, send an instruction with `evidence: strict`.
- Expected: the outcome says "demandé strict · plafond de la machine light · appliqué light" and holds no file
  name, no command and no diff. A `.claude/settings.json` in the project that tries to set the option changes
  nothing.
- [x] Seen on 2026-12-22

### 10. Mission with an exhausted budget

- Gesture: open a mission with `max_instructions: 2` on a session, send two instructions with `mission`, then a
  third. Try another project or another session with the same mission. Close it.
- Expected: the first two are accepted and say "1 sur 2", "2 sur 2". The third is refused with the reason;
  another target is refused. `mission_status` shows the contract, the budget and the two instructions with
  their state. After `close_mission`, any sending is refused with the reason. `journal` has one "consigne
  refusée" line per refusal, with its reason and the length of the text, never the text.
- [x] Seen on 2026-12-22

### 11. Pause, then resume

- Gesture: send an instruction to a session busy in a long turn, call `pause(on: true)` with a reason, send
  another instruction, call `status` and `wait_for_instruction`, then lift the pause on your own request.
- Expected: during the pause, sending is refused, `status` and `wait_for_instruction` start with the pause
  line, and nothing is injected in any session. After the lift, the queued instruction is delivered if it is
  less than 15 minutes old. `journal` has "pause posée" and "pause levée" with the caller, and "consigne
  refusée · … pause active" for the instruction sent during the pause.
- [x] Seen on 2026-12-22

### 12. Relay restarted from 2.1.0 to the current version (2.2.3)

- Gesture: with a session still running the 2.1.0 relay against the new Worker, send an instruction and check it
  arrives. Update the plugin, restart the session, send another one, then restart the session once more right
  after an instruction was delivered.
- Expected: the 2.1.0 relay works as before. After the update, each instruction is injected exactly once, even
  across the restart; an instruction delivered but not confirmed is served again 20 to 30 seconds later and is
  still injected only once.
- [ ] Seen

### 13. Instruction blocked by the hook in bypassPermissions

- Gesture: with the plugin at 2.2.3, type a prompt in a session in its default mode and let the turn end.
  Without typing anything else, switch the idle session to `bypassPermissions`, then send it an instruction and
  call `wait_for_instruction`.
- Expected: `send_instruction` accepts, since the Worker still knows the former mode, and the instruction is
  written to the terminal. The prompt is blocked there with the sentence "passe-plat refuses a remote
  instruction while the session is in bypassPermissions: nothing was run.", and the model does nothing. The
  outcome says "REFUSÉE — session en bypassPermissions au moment du prompt : la consigne n'a pas été prise en
  charge"; `journal` has one "consigne refusée" line with that reason, by the hook of the session; `status` then
  says the session is in `bypassPermissions`, and a new instruction is refused at once. If the model acts on the
  instruction, or if the outcome says "PROBABLEMENT PERDUE" instead of "REFUSÉE" (the prompt was blocked but its
  event did not reach the Worker), note which.
- [ ] Seen

### 14. Wording for an instruction received in the middle of a turn

- Gesture: send an instruction that keeps the session busy for two minutes or so. Once `status` shows it
  running, send a second instruction to the same session. Read the answer of `send_instruction`, call `status`
  and `wait_for_instruction` on the second one during the turn, then again two minutes after the turn ended.
  Then send the second instruction once more.
- Expected: the answer of the second `send_instruction` carries the warning "⚠ La session visée est en plein
  tour". The session shows the second instruction as an external message and does not run it. During the turn,
  `status` and the outcome say "remise en plein tour, où Claude Code la présente comme un message externe sans
  l'exécuter"; 90 seconds after the end of the turn the outcome is "PROBABLEMENT PERDUE" with the same reason,
  and never "(session lancée sans le canal ?)". Sent again after the turn, it runs and closes as usual.
- [ ] Seen

### 15. A Stop sent again

- Gesture: start a session with `PASSE_PLAT_DEBUG=1` in its environment, so that the hook says on stderr what
  it does. Send an instruction that runs for a minute or so. During the turn, make the requests to the Worker
  hang without an answer (a firewall rule that drops the packets, not one that rejects them); lift it two or
  three seconds after the turn ended. Do it a second time and leave it in place for a minute. Then a third
  time with the network cut outright, so that each request fails at once.
- Expected, requests answered again in time: the end of the turn waits a few seconds, the hook says it is
  "sending the Stop again (same sent_at)", and the outcome closes once, with its evidence; if the end-of-turn
  message is a final report, `last_report` holds it once, not twice. Requests left hanging: the end of the
  turn waits about 8.5 seconds and no longer (that is a ceiling, reached only when nothing answers), the hook
  says it has "given up", the session is not disturbed otherwise; the Worker never learns that the turn ended,
  and the evidence of that turn is gone from the machine. Network cut outright: three failures in less than a
  second, then "given up after 3 attempts", with the same loss.
- [ ] Seen

## Known limits to keep in mind while testing

- The channel needs its launch option: a session started without it never receives anything.
- Client-side MCP Tasks are not proven: until trial 7 passes, `wait_for_instruction` is the transport to rely on.
- Claude Code may alter the text of an instruction when it injects it: avoid angle-bracket tags in instructions.
- An instruction that reaches a session in the middle of a turn is not run (trial 14): outside that trial, send
  one instruction at a time and wait for its outcome.
