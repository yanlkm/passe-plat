# passe-plat

A relay between local Claude Code sessions and claude.ai: a Cloudflare Worker (`worker/`, MCP server + hook
endpoints, D1) and a Claude Code plugin (`plugin/`, hooks + channel relay).

## Rules

- **No push to GitHub** (`github` remote). Pushing to GitLab (`origin`) is allowed after a commit, fast-forward only.
- **No deployment and no remote migration** unless an instruction asks for it expressly. Never run
  `npm run deploy`, `wrangler deploy` or `wrangler d1 migrations apply --remote` on your own.
- **One commit per step on `master`**, at the end, once the verification passes.
- **The repository is public.** No client, project or machine name, no account identifier, no Worker
  URL: not in code, tests, commits or reports. Tests use made-up names and `localhost`.
- **D1 migrations are additive only**: new columns, new tables. Never drop, rename or rewrite.
- **A newer Worker must serve an older relay** (the published plugin) without breaking anything.
- **No dependency in the plugin** (Node built-ins only). In the Worker, an official MCP SDK package is allowed
  when it is needed; nothing else.
- **New behaviour is additive.** The four original tools (`status`, `last_report`, `send_instruction`,
  `answer_permission`) keep their behaviour for a client that declares nothing new. One accepted exception: the
  pause and the hourly brake (30 instructions per project) make `send_instruction` refuse for such a client too.
- **No in-memory state in the Worker.** Every request is a separate invocation; keep it to about ten D1 queries.
  Two accepted exceptions: `wait_for_instruction` makes one D1 query per read, 16 at most for its longest wait
  (45 seconds); and `src/oauth.ts` keeps the two OAuth server objects it builds (authorization server and
  resource server) in a module variable for the life of the isolate, keyed by the public URL. They hold
  configuration (issuer, resource address, scope, endpoint paths) and what the OAuth library caches inside
  them (public keys of clients that sign their requests): no token, no session.
- Protocol work: read the specification and the installed SDK before coding. Never invent a message format.

## Verification

One command, from the repository root. It exits non-zero at the first failure:

```sh
./verify.sh
```

It runs, in order: `npm run typecheck` and `npm test` in `worker/` (the tests start three local `workerd`
instances on ports 8787, 8788 and 8789, offline), `node --test "plugin/test/*.test.mjs"`, and
`claude plugin validate ./plugin` when the `claude` CLI is installed.

A single Worker suite against an instance that already runs:

```sh
cd worker && RELAY_URL=http://localhost:8787 MCP_TOKEN=test-mcp-token node --test test/tasks.test.mjs
```

## Working method

- Agents live in `.claude/agents/`: `worker-impl` (edits `worker/` only), `plugin-impl` (edits `plugin/` only),
  `verifier` (read-only).
- Implement in parallel when the files do not overlap, one agent per side.
- Before any final report, run the `verifier`: it reruns `./verify.sh`, rereads the diff against the
  instruction's "Fini quand" criteria, looks for untested cases, and changes nothing. Fix what it objects to and
  run it again until it has no objection.

## Final report

The last message of a finished instruction starts with a line beginning with `RAPPORT FINAL`, then:

1. what was done;
2. what was verified and how (commands and exit codes);
3. deviations from the instruction, each with its reason;
4. what is left.

When the instruction asks for it, a "Patch" section follows: the start and end commit hashes, then the output of
`git format-patch --stdout <start>..HEAD`, gzip-compressed and base64-encoded on one line (with node and zlib),
in a code block.
