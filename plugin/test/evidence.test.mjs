// Evidence: the relay's starting point, the command log and the Stop hook, against real temporary git
// repositories and a fake Worker. Run: node --test "plugin/test/*.test.mjs"
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ISOLATE } from "./helpers/isolate.mjs";
import {
  DIFF_CAPS, MASK, NO_START_NOTE, budgetFrom, capDiff, capDiffByFile, ceilingFor, collectEvidence, commandEntry, dataDir, instructionTags, isCheckCommand,
  isSecretPath, isTestPath, loadRecord, lowerLevel, maskCommand, normLevel, parseProjectEntries, paths, recordInjection, settingsCeiling, snapshot, tasksFinished,
  technicalPrompt, turnStart, userSettingsPath,
} from "../lib/evidence.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "tok-test";
const scratch = mkdtempSync(join(tmpdir(), "passe-plat-evidence-"));
// The shared data folder is under the home folder: the tests get a home of their own, and hand it to every child.
process.env.HOME = process.env.USERPROFILE = mkdtempSync(join(scratch, "home-"));
// The temporary indexes of the snapshots go to the system's temporary folder, which other test files and any
// real session of the installed plugin share. This file and every child it starts get a temporary folder of
// their own, so that what is counted there is only what this file made. (`scratch` itself is created above,
// in the real one.) It travels with HOME, which every child of this file is given.
const TMP = mkdtempSync(join(scratch, "tmp-"));
process.env.TMPDIR = process.env.TMP = process.env.TEMP = TMP;
const HOME = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, TMPDIR: TMP, TMP, TEMP: TMP };
let fake, base;
const calls = []; // { path, body, raw, sent_at }: body and raw without the forwarder's `sent_at`
const unstamped = []; // hook bodies that came without `sent_at` as their last field: there must be none
const queue = { instructions: [] };
let refuseEvidence = 0; // HTTP status the fake Worker answers to a body that carries evidence

before(async () => {
  fake = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      // The forwarder appends exactly one field to every JSON event, last: `sent_at`. It is taken off here and
      // kept aside, so that every assertion below still compares the rest of the body byte for byte.
      let sent_at;
      const stamp = req.url.startsWith("/hook") ? /,"sent_at":(\d+)\}$/.exec(raw) : null;
      if (stamp) {
        sent_at = Number(stamp[1]);
        raw = `${raw.slice(0, stamp.index)}}`;
      } else if (req.url.startsWith("/hook") && raw.startsWith("{")) unstamped.push(raw);
      let body = null;
      try { body = JSON.parse(raw); } catch {}
      calls.push({ path: req.url, body, raw, sent_at });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
      if (req.url === "/pull") {
        res.setHeader("content-type", "application/json");
        // like the real Worker, nothing is handed over to a relay that holds
        return res.end(JSON.stringify({ instructions: body?.hold ? [] : queue.instructions.splice(0), verdicts: [] }));
      }
      if (refuseEvidence && body?.evidence) return res.writeHead(refuseEvidence).end();
      res.writeHead(204).end();
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${fake.address().port}`;
});
const children = new Set(); // relays started here: none may outlive the tests, even a failed one
after(() => {
  for (const child of children) child.kill();
  fake.close();
  rmSync(scratch, { recursive: true, force: true });
});

let counter = 0;
const dir = (name) => {
  const d = join(scratch, `${name}-${++counter}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const put = (cwd, file, content) => (mkdirSync(join(cwd, file, ".."), { recursive: true }), writeFileSync(join(cwd, file), content));
const lines = (n, prefix = "line") => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n") + "\n";

/** A repository with one commit: a.txt (20 lines), b.txt, a .gitignore that ignores `ignored/` and `*.log`. */
function repo() {
  const d = dir("repo");
  git(d, "init", "-q", "-b", "master");
  put(d, "a.txt", lines(20));
  put(d, "b.txt", "b\n");
  put(d, ".gitignore", "ignored/\n*.log\n");
  git(d, "add", "-A");
  git(d, "commit", "-q", "-m", "first");
  return d;
}

const hook = (script, args, input, env) =>
  new Promise((resolve) => {
    // process.execPath, not "node": some tests run the hook with a PATH that holds nothing.
    const c = spawn(process.execPath, [...ISOLATE, `${root}hooks/${script}`, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("exit", (code) => resolve({ code, out }));
    c.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
const SILENT = { code: 0, out: "" };
const tag = (...ids) => ids.map((id) => `<channel source="plugin:passe-plat:relay" instruction="${id}">\ndo this\n</channel>`).join("\n");
const bash = (sid, command, extra = {}) => ({ session_id: sid, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, tool_response: { stdout: "" }, ...extra });
const bashFailed = (sid, command, error, extra = {}) => ({ session_id: sid, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command }, error, ...extra });
const stopEvent = (sid, cwd, extra = {}) => ({ session_id: sid, cwd, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "RAPPORT FINAL fait", background_tasks: [], ...extra });
/** What the forwarder lets out of an event: the fields the Worker reads. `stop_hook_active`, for one, stays here. */
const WIRE = ["session_id", "hook_event_name", "cwd", "permission_mode", "prompt", "last_assistant_message", "background_tasks", "session_crons", "error", "notification_type"];
const wire = (event) => Object.fromEntries(Object.entries(event).filter(([k]) => WIRE.includes(k)));
const posted = (sid, name = "Stop") => calls.filter((c) => c.path === "/hook" && c.body?.session_id === sid && c.body.hook_event_name === name);

function envFor(project, extra = {}) {
  return {
    PATH: process.env.PATH, ...HOME, CLAUDE_PLUGIN_DATA: dir("data"), CLAUDE_PROJECT_DIR: project,
    CLAUDE_PLUGIN_OPTION_RELAY_URL: base, CLAUDE_PLUGIN_OPTION_HOOK_TOKEN: TOKEN, ...extra,
  };
}

const promptEvent = (sid, ids) => ({ session_id: sid, hook_event_name: "UserPromptSubmit", prompt: ids.length ? tag(...ids) : "a prompt typed by the user" });
/** The synchronous UserPromptSubmit hook: silent, exit 0, always. */
const start = async (sid, ids, env) => assert.deepEqual(await hook("turn-start.mjs", [], promptEvent(sid, ids), env), SILENT);

/** A user settings file that gives this plugin the options, as Claude Code stores them. */
function settingsFile(options, key = "passe-plat@passe-plat") {
  const file = join(dir("home"), "settings.json");
  writeFileSync(file, JSON.stringify({ pluginConfigs: { [key]: { options } } }));
  return file;
}
const optionEnv = (o) => ({
  ...(o.evidence_ceiling !== undefined ? { CLAUDE_PLUGIN_OPTION_EVIDENCE_CEILING: o.evidence_ceiling } : {}),
  ...(o.evidence_projects !== undefined ? { CLAUDE_PLUGIN_OPTION_EVIDENCE_PROJECTS: typeof o.evidence_projects === "string" ? o.evidence_projects : JSON.stringify(o.evidence_projects) } : {}),
});

/**
 * One whole turn: injection (as the relay does it), the synchronous start hook, what the turn does, its shell
 * commands, Stop. Without `ceiling`, Stop goes through the real hook in a child process and the evidence is
 * what the fake Worker received: that can only be light, since the child reads the real user's settings.
 * With `ceiling`, the collection runs in-process with an injected user settings file that says the same as
 * the options in the environment.
 */
async function turn({ project, level, ceiling, env: extra, startEnv, stopEnv, ids = [12], during, commands = [], stop = {} }) {
  const sid = `sess-${++counter}`;
  const env = envFor(project, extra);
  for (const id of ids) await recordInjection(sid, { id, evidence: level }, project, { env });
  await start(sid, ids, { ...env, ...startEnv });
  await during?.({ sid, env });
  for (const c of commands) assert.deepEqual(await hook("command-log.mjs", [], typeof c === "string" ? bash(sid, c) : { ...c, session_id: sid }, env), SILENT);
  const event = stopEvent(sid, project, stop);
  if (ceiling) {
    const options = { evidence_ceiling: ceiling };
    const evidence = await collectEvidence(event, { env: { ...env, ...optionEnv(options), ...stopEnv }, settingsPath: settingsFile(options) });
    return { sid, env, event, evidence, raw: JSON.stringify(evidence) };
  }
  const result = await hook("forward.mjs", ["hook"], event, { ...env, ...stopEnv });
  const call = posted(sid).at(-1);
  return { sid, env, event, result, call, evidence: call?.body?.evidence, raw: call?.raw ?? "" };
}

const LIGHT_KEYS = ["v", "instructions", "requested", "requested_by", "baseline", "ceiling", "applied", "git", "git_note", "branch", "head_before", "head_after", "commits", "files_changed", "insertions", "deletions", "turn_ms", "commands", "commands_failed", "checks_run", "timed_out"];
const NORMAL = { level: "normal", ceiling: "normal" };
const STRICT = { level: "strict", ceiling: "strict" };

// ------------------------------------------------------------------------------------------------ units

test("levels: unknown or absent means light; the applied level is the lower of the two", () => {
  for (const v of [undefined, null, "", "max", 3, {}, "STRICTER"]) assert.equal(normLevel(v), "light");
  assert.equal(normLevel(" Strict "), "strict");
  assert.equal(lowerLevel("strict", "light"), "light");
  assert.equal(lowerLevel("normal", "strict"), "normal");
  assert.equal(lowerLevel("strict", "nonsense"), "light");
});

test("ceiling: general option, then the entry of the exact project, in both serializations; invalid entries ignored", () => {
  const project = dir("proj");
  const other = dir("other");
  const link = join(scratch, `link-${++counter}`);
  symlinkSync(project, link);
  // the options say the same in the environment and in the user's settings file
  const ceiling = (general, projects, where = project) => {
    const options = { ...(general !== undefined ? { evidence_ceiling: general } : {}), ...(projects !== undefined ? { evidence_projects: projects } : {}) };
    const viaSettings = settingsCeiling(where, settingsFile(options));
    assert.equal(ceilingFor(where, optionEnv(options), settingsFile(options)), viaSettings, "environment and settings file read alike");
    return viaSettings;
  };
  assert.equal(ceiling(), "light", "nothing set");
  assert.equal(ceiling("normal"), "normal");
  assert.equal(ceiling("everything"), "light", "invalid general value");
  // raising, as an array and as one string split on newlines, commas or semicolons
  assert.equal(ceiling("light", [`${other}=normal`, `${project}=strict`]), "strict");
  assert.equal(ceiling("light", `${other}=normal\n${project}=strict`), "strict");
  assert.equal(ceiling("light", `${other}=normal, ${project} = strict`), "strict");
  assert.equal(ceiling("light", `${other}=normal;${project}=normal`), "normal");
  assert.equal(ceiling("light", JSON.stringify([`${project}=strict`])), "strict", "a JSON array in a string");
  // lowering
  assert.equal(ceiling("strict", [`${project}=light`]), "light");
  assert.equal(ceiling("strict", `${project}=normal`), "normal");
  // another project's entry, a parent folder, a relative path, an unknown level: no effect
  assert.equal(ceiling("light", [`${other}=strict`, `${scratch}=strict`, "proj=strict", `${project}=max`, `${project}`, 7]), "light");
  // resolved real paths are compared
  assert.equal(ceiling("light", `${project}=strict`, link), "strict");
  assert.equal(ceiling("light", `${link}/=strict`), "strict");
  assert.deepEqual(parseProjectEntries('["/a/b=strict","nope","/c=x"]'), [{ path: "/a/b", level: "strict" }]);
  assert.deepEqual(parseProjectEntries("/a=b=normal"), [{ path: "/a=b", level: "normal" }], "the level is after the last =");
  assert.deepEqual(parseProjectEntries(undefined), []);
});

test("ceiling: the lower of the environment and the user's settings file; the environment alone never raises it", () => {
  const project = dir("proj");
  const strictEnv = { CLAUDE_PLUGIN_OPTION_EVIDENCE_CEILING: "strict", CLAUDE_PLUGIN_OPTION_EVIDENCE_PROJECTS: `${project}=strict` };
  const missing = join(scratch, "no-such-home", "settings.json");
  const broken = join(dir("home"), "settings.json");
  writeFileSync(broken, "{ not json");
  const raw = (content) => (writeFileSync(join(dir("home"), "s.json"), JSON.stringify(content)), join(scratch, `home-${counter}`, "s.json"));
  // (b) is light: file missing, unreadable, no path, no entry, entry of another plugin, entry without evidence options
  for (const settings of [
    missing, broken, null, raw({}), raw({ pluginConfigs: null }), raw({ pluginConfigs: { "other@passe-plat": { options: { evidence_ceiling: "strict" } } } }),
    raw({ pluginConfigs: { "passe-plat-evil@x": { options: { evidence_ceiling: "strict" } } } }), raw({ pluginConfigs: { "passe-plat@passe-plat": { options: { relay_url: "http://localhost" } } } }),
    raw({ env: strictEnv, evidence_ceiling: "strict" }),
  ]) {
    assert.equal(settingsCeiling(project, settings), "light");
    assert.equal(ceilingFor(project, strictEnv, settings), "light", "the environment alone cannot raise the ceiling");
  }
  // both must agree: the result is the lower one
  assert.equal(ceilingFor(project, strictEnv, settingsFile({ evidence_ceiling: "normal" })), "normal");
  assert.equal(ceilingFor(project, strictEnv, settingsFile({ evidence_ceiling: "strict" })), "strict");
  assert.equal(ceilingFor(project, { CLAUDE_PLUGIN_OPTION_EVIDENCE_CEILING: "normal" }, settingsFile({ evidence_ceiling: "strict" })), "normal");
  assert.equal(ceilingFor(project, {}, settingsFile({ evidence_ceiling: "strict" })), "light", "nor does the settings file alone");
  assert.equal(ceilingFor(project, strictEnv, settingsFile({ evidence_ceiling: "strict", evidence_projects: [`${project}=light`] })), "light");
  assert.equal(ceilingFor(project, strictEnv, settingsFile({ evidence_projects: `${project}=normal` })), "normal");
  // every entry of this plugin counts, whatever the marketplace; the lowest of those that set an evidence option
  assert.equal(settingsCeiling(project, settingsFile({ evidence_ceiling: "strict" }, "passe-plat")), "strict");
  assert.equal(settingsCeiling(project, settingsFile({ evidence_ceiling: "normal" }, "passe-plat@inline")), "normal");
  assert.equal(settingsCeiling(project, raw({ pluginConfigs: { "passe-plat@a": { options: { evidence_ceiling: "strict" } }, "passe-plat@b": { options: { evidence_ceiling: "normal" } }, "passe-plat@c": { options: {} } } })), "normal");
  // the default path is in the home folder of the account database, whatever the environment says
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const real = userSettingsPath();
  try {
    process.env.HOME = dir("fake-home");
    process.env.CLAUDE_CONFIG_DIR = dir("fake-config");
    assert.equal(userSettingsPath(), real);
    assert.ok(!real.startsWith(scratch) && /[\\/]\.claude[\\/]settings\.json$/.test(real));
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
  // the budget can only be lowered
  assert.deepEqual(["999999", "3001", "50", "0", "abc", "", "-1", undefined].map((v) => budgetFrom({ PASSE_PLAT_EVIDENCE_BUDGET_MS: v })), [3000, 3000, 50, 0, 3000, 3000, 3000, 3000]);
});

test("guard rails: secret-looking paths, test paths", () => {
  for (const p of [
    ".env", ".env.local", "app/.env.production", "certs/server.pem", "tls.key", "a.p12", "a.pfx", "a.crt", "a.cer", "a.jks", "release.keystore",
    "home/.ssh/id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_ed25519.pub", "worker/.dev.vars", ".dev.vars.staging", "x.vars", "infra/main.tfvars",
    ".npmrc", ".netrc", ".htpasswd", "kubeconfig", "config/my-secrets.json", "src/Credentials.ts", "secrets/readme.md", "config.prod.json",
    "settings.production.yaml", "wrangler.prod.toml", "WRANGLER.PROD.JSONC",
    "prod.env", "config/app.env", "config/production.yml", "config/prod.yaml", "config/production/db.json", "application-production.yml",
    "application-prod.properties", "values-production.yaml", "settings_production.py", "prod/db.json", "deploy/prod", "env_prod.sh",
    "service-account.json", "keys/service-account-main.json", "AuthKey_ABC.p8", "store.pkcs12", "cert.der", "signing.asc", ".docker/config.json",
    "home/.docker/config.json", "ansible/group_vars/all.yml", "host_vars/web1/main.yml", "vars.yml", "roles/db/vars.yaml", "prod.auto.tfvars",
    "x.auto.tfvars.json", "secrets.yaml", "secrets.json",
    // review round 2 (S10): names that say what they hold
    ".mcp.json", "app/.mcp.json", ".cursor/mcp.json", "tokens.json", "config/token.yaml", "passwords.txt", "password.txt", "passwd", "auth.json", ".auth.json",
    "home/.aws/config", ".aws/credentials", ".ssh/config", ".ssh/known_hosts", "home/.gnupg/pubring.kbx", ".kube/config", ".config/gcloud/application_default.json",
    ".claude/settings.local.json", "local.settings.json", "apikey.txt", "api_keys.json", "api-key", "ci.token", "site.ovpn", "svc.keytab", "_netrc", ".my.cnf",
    ".vault-token", ".dockercfg", "firebase-adminsdk-abc12.json", "proj-firebase-adminsdk-x1-000.json",
  ]) assert.equal(isSecretPath(p), true, p);
  for (const p of [
    "src/a.ts", "README.md", "environment.ts", "keys.md", "product.ts", "src/products/list.ts", "reproduce.md", "vars.ts", "src/vars/index.js", "wrangler.toml",
    "env.example.md", "src/keyboard.js", "docker/config.json", "config.json", "improduct.md", "approd.js", "service.json", "envelope.ts",
    // ordinary code and configuration with a similar name stay in the diff
    "src/auth.ts", "auth.js", "lib/auth/index.ts", "src/tokens.ts", "token.py", "tokenizer.json", "passwords.rb", "src/password.tsx", "mcp.ts", "src/mcp/server.json",
    "aws/config.ts", "src/aws/config", "settings.json", ".claude/settings.json", "package.json", "author.json", "apikey.go", "kube/config", "ssh/config.md",
    "authors.txt", "passwd.c", "config/gcloud/x.json",
  ]) assert.equal(isSecretPath(p), false, p);
  for (const p of ["test/a.test.ts", "src/a.spec.js", "plugin/test/plugin.test.mjs", "pkg/thing_test.go", "tests/test_api.py", "test_api.py", "src/__tests__/a.js", "app/FooTest.java"]) assert.equal(isTestPath(p), true, p);
  for (const p of ["src/a.ts", "src/contest.ts", "latest/report.md", "attest.js"]) assert.equal(isTestPath(p), false, p);
});

test("checks_run: one function says whether a command looks like a test run or a type check", () => {
  for (const c of [
    "npm test", "npm t", "npm run test:unit -- --watch=false", "pnpm test", "yarn test", "bun test", "cd worker && npm test", "node --test plugin/test/",
    "node --experimental-strip-types --test", "npx jest src", "npx vitest run", "mocha", "pytest -q", "python -m pytest", "python3 -m unittest", "go test ./...", "go vet ./...",
    "cargo test", "cargo check", "cargo clippy -- -D warnings", "npx tsc --noEmit", "npm run typecheck", "pnpm type-check", "mypy .", "pyright",
    "vendor/bin/phpunit", "bundle exec rspec", "./verify.sh", "bash verify.sh && echo ok", "make test",
  ]) assert.equal(isCheckCommand(c), true, c);
  for (const c of ["ls -la", "git status", "npm install", "npm run build", "node script.mjs", "cat testing.md", "go build ./...", "cargo build", "echo done", "", undefined]) assert.equal(isCheckCommand(c), false, String(c));
});

test("checks_run: yes only when a test or type-check program is RUN, not when its name is an argument of cat, grep, sed, ls, wc, head or git", () => {
  // the reading commands of a turn that ran no test at all
  for (const c of [
    "cat verify.sh", "grep -n test worker/test/run-all.sh", "git diff -- worker/test/budget.test.mjs", "ls worker/test", "sed -n 1,40p verify.sh", "wc -l worker/test/run-all.sh",
    "head -20 worker/test/run-all.sh", "git log --oneline -- verify.sh", "git add plugin/test/evidence.test.mjs && git commit -m \"test: more cases\"", "grep -rn vitest .",
    "grep -n typecheck package.json", "cat package.json | grep tsc", "ls node_modules/.bin/jest", "echo vitest", "echo 'npm test'", "git commit -m \"fix; npm test passes\"",
    "git commit -m \"fix\n\nnpm test passes\"", "cat <<EOF > notes.txt\nnpm test\nEOF", "rg --files | grep pytest", "find . -name 'tsc*'", "which tsc", "man pytest",
    "cd worker/test && ls", "cat worker/test/run-all.sh | head", "git show HEAD:verify.sh", "less jest.config.js", "npm run build # then npm test", "npm view jest version",
    "wc -l plugin/test/*.test.mjs", "git grep -n 'node --test'", "diff verify.sh verify.sh.bak", "chmod +x verify.sh",
  ]) assert.equal(isCheckCommand(c), false, c);
  // the same programs, run: directly, after cd, behind env, npx, a shell, a pipe
  for (const c of [
    "npm test", "npm run test", "npm run typecheck", "npm run test:unit", "npm --prefix worker test", "node --test \"plugin/test/*.test.mjs\"", "tsc", "tsc --noEmit -p .", "vitest run",
    "jest", "pytest", "./verify.sh", "sh ./verify.sh", "bash worker/test/run-all.sh", "./worker/test/run-all.sh", "cd worker && npm test", "cd x && env FOO=1 npx vitest run",
    "env -u RELAY_URL -u MCP_TOKEN node --test \"plugin/test/*.test.mjs\"", "env NODE_ENV=test npm test", "NODE_ENV=test npx jest", "npx --yes tsc --noEmit",
    "cd /repo && ./verify.sh 2>&1 | tail -20", "ls && npm test", "cat verify.sh; ./verify.sh", "(cd worker && npm run typecheck)", "bash -c \"cd worker && npm test\"",
    "timeout 120 npm test", "git status\nnpm test", "out=$(npm test 2>&1)", "pnpm exec vitest", "yarn typecheck", "python -m pytest -q", "uv run pytest", "if ./verify.sh; then echo ok; fi",
  ]) assert.equal(isCheckCommand(c), true, c);
});

test("commands: the values that look like credentials are masked, the names stay, an ordinary command is left alone", () => {
  const masked = {
    'curl -H "Authorization: Bearer abc.DEF-123" http://localhost:8787/hook': `curl -H "Authorization: ${MASK}" http://localhost:8787/hook`.replace(MASK, `Bearer ${MASK}`),
    "curl -H 'authorization: bearer abc123' localhost": `curl -H 'authorization: bearer ${MASK}' localhost`,
    'curl -H "Authorization: Basic dXNlcjpwYXNz" localhost': `curl -H "Authorization: Basic ${MASK}" localhost`,
    "mysql --user root --password hunter2 db": `mysql --user root --password ${MASK} db`,
    "mysql --password=hunter2 db": `mysql --password=${MASK} db`,
    "tool --token abc --secret=def --api-key ghi --api-key=jkl": `tool --token ${MASK} --secret=${MASK} --api-key ${MASK} --api-key=${MASK}`,
    'tool --client-secret "two words" --auth-token=\'x y\' run': `tool --client-secret ${MASK} --auth-token=${MASK} run`,
    "PGPASSWORD=hunter2 psql -h localhost": `PGPASSWORD=${MASK} psql -h localhost`,
    "export API_KEY=abc123; GH_TOKEN=def ./deploy.sh": `export API_KEY=${MASK}; GH_TOKEN=${MASK} ./deploy.sh`,
    'env client_secret="a b" my_pass=c node x.mjs': `env client_secret=${MASK} my_pass=${MASK} node x.mjs`,
    "cd x && AWS_SECRET_ACCESS_KEY=abc aws s3 ls": `cd x && AWS_SECRET_ACCESS_KEY=${MASK} aws s3 ls`,
    "git clone https://bob:hunter2@localhost/x.git": `git clone https://bob:${MASK}@localhost/x.git`,
  };
  for (const [command, expected] of Object.entries(masked)) {
    assert.equal(maskCommand(command), expected, command);
    assert.equal(maskCommand(expected), expected, "masking twice changes nothing");
    assert.ok(!/hunter2|abc123|abc\.DEF|dXNlcjpwYXNz|two words/.test(maskCommand(command)), command);
  }
  // an ordinary command with "=" or with one of the words is not damaged
  for (const command of [
    "NODE_ENV=test npm test -- --watch=false", "git config user.name=someone", "make CC=gcc -j4", "node --test --test-reporter=spec", "a=b; echo $a", "x == y",
    "grep -n 'token' src/auth.ts", "cat tokens.md", "psql --no-password -h localhost", "tool --password", "curl http://localhost:8787/path?a=b", "git log --format=%H -1",
    "echo Bearer", "ls --color=auto", "docker run -e MODE=dev image", "git clone https://localhost/x.git", "ssh user@localhost", "",
  ]) assert.equal(maskCommand(command), command, command);
  // the value is the whole shell word, never a piece of it, and nothing of the rest of the command goes away
  const whole = {
    "PASS_COUNT=$((PASS_COUNT+1)); echo $PASS_COUNT": `PASS_COUNT=${MASK}; echo $PASS_COUNT`,
    "TOKEN=$(cat f) run": `TOKEN=${MASK} run`,
    "TOKEN=$(cat \"$(dirname x)/f\") run --fast": `TOKEN=${MASK} run --fast`,
    "API_KEY=\u0060cat key.txt\u0060 node x.mjs": `API_KEY=${MASK} node x.mjs`,
    "DB_PASS=${DB_PASS:-not set} ./run.sh": `DB_PASS=${MASK} ./run.sh`,
    "MY_SECRET='a b'\"c d\"e f": `MY_SECRET=${MASK} f`,
    'bash -c "API_KEY=abc123 ./run.sh" && ls': `bash -c "API_KEY=${MASK} ./run.sh" && ls`,
    "(GH_TOKEN=abc123 gh api x) > out.txt": `(GH_TOKEN=${MASK} gh api x) > out.txt`,
    "KEYBOARD=fr setxkbmap": `KEYBOARD=${MASK} setxkbmap`, // the name CONTAINS key: masked, and accepted
    "tool --password hunter2 < in.txt": `tool --password ${MASK} < in.txt`,
    "tool --db-password=hunter2|tee log": `tool --db-password=${MASK}|tee log`,
    "tool --api_key abc123 --apikey abc123 --passphrase 'two words' x": `tool --api_key ${MASK} --apikey ${MASK} --passphrase ${MASK} x`,
    'curl -H "X-Upstream: Bearer abcdefghijklmnop1234" localhost': `curl -H "X-Upstream: Bearer ${MASK}" localhost`,
    "curl -H Authorization:Bearer\\ abc123 localhost": "curl -H Authorization:Bearer\\ abc123 localhost", // not a form this reads: left as it is
  };
  for (const [command, expected] of Object.entries(whole)) {
    assert.equal(maskCommand(command), expected, command);
    assert.equal(maskCommand(expected), expected, `twice: ${command}`);
  }
  // ordinary commands that look like the forms above are left exactly as they are
  for (const command of [
    "tool --password-stdin < f", "docker login --password-stdin < token.txt", "jest --passWithNoTests src", "rg Bearer src", 'echo "Bearer of news came"',
    "tool --token-file x", "tool --secret-name my-app --key-file k.pem", "tool --token < f", "tool --token | cat", "tool --password; ls", "tool --token -v", "tool --token=-",
    "tool --tokens 3 --keys a --pass-through x --no-secret-scan .", "grep -rn 'Bearer ' src | head", "git log --grep=Bearer -5", "echo Bearer short-word",
    "COUNT=$((COUNT+1))", "N=$(cat f) run", "ssh-keygen -t ed25519 -f out", "curl https://localhost:8787/a:b@c", "node --test --test-name-pattern=token",
  ]) assert.equal(maskCommand(command), command, command);
  // one pass, whatever the command: this runs in a synchronous hook
  const t0 = Date.now();
  for (const long of [
    "-".repeat(30_000), "--".repeat(100_000) + "token", "--a-".repeat(50_000), "A_KEY=$(".repeat(50_000), "X_TOKEN=" + "\"".repeat(99_999), "://a".repeat(60_000),
    "Bearer ".repeat(40_000), "Authorization: ".repeat(20_000), "a=".repeat(100_000), "x".repeat(300_000) + "=", " A_PASS=".repeat(40_000),
  ]) assert.equal(typeof maskCommand(long), "string");
  assert.ok(Date.now() - t0 < 1500, `masking eleven very long commands took ${Date.now() - t0} ms`);
  // masked when the line is written to the local log, so the value is not kept on the disk either
  assert.equal(commandEntry(bash("s", "PGPASSWORD=hunter2 psql"), 1).command, `PGPASSWORD=${MASK} psql`);
  // and detecting a check is not disturbed by it
  assert.equal(isCheckCommand(maskCommand("API_TOKEN=abc npm test")), true);
});

test("diff cap by file: a short file between two long ones keeps its whole diff; test files give way first", () => {
  const file = (path, n, word = "line") => `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${n} @@\n${Array.from({ length: n }, (_, i) => `+${word} ${i + 1} of ${path}`).join("\n")}\n`;
  const small = file("src/small.js", 5);
  // the case of the review: about 153,000 characters, cap 150,000, a small file in the middle
  const big = file("src/a.js", 3400) + small + file("src/z.js", 3400);
  assert.ok(big.length > DIFF_CAPS.strict && big.length < 170_000);
  const middle = capDiff(big, DIFF_CAPS.strict);
  assert.ok(!middle.text.includes("small.js"), "the plain cut in the middle swallows the small file: this is the defect");
  const byFile = capDiffByFile(big, DIFF_CAPS.strict);
  assert.ok(byFile.text.length <= DIFF_CAPS.strict);
  assert.ok(byFile.text.includes(small), "the small file is whole");
  for (const path of ["src/a.js", "src/small.js", "src/z.js"]) assert.ok(byFile.text.includes(`diff --git a/${path} b/${path}\n`), `${path} keeps its header`);
  const markers = [...byFile.text.matchAll(/\n\[… (\d+) characters cut …\]\n/g)];
  assert.equal(markers.length, 2, "each long file is cut in its own middle");
  assert.equal(markers.reduce((n, m) => n + Number(m[1]), 0), byFile.cut);
  assert.equal(byFile.text.length - markers.reduce((n, m) => n + m[0].length, 0) + byFile.cut, big.length, "kept + cut = original");
  assert.ok(byFile.text.includes("+line 1 of src/a.js\n") && byFile.text.includes("+line 3400 of src/a.js\n"), "beginning and end of a cut file are kept");

  // tests first: when cutting the test files is enough, no other file loses a character
  const withTests = file("src/a.js", 1500) + small + file("test/a.test.js", 3000) + file("src/z.js", 1500);
  const first = capDiffByFile(withTests, 100_000);
  assert.ok(first.text.length <= 100_000 && first.cut > 0);
  for (const whole of [file("src/a.js", 1500), small, file("src/z.js", 1500)]) assert.ok(first.text.includes(whole), "a file that is not a test is whole");
  assert.equal([...first.text.matchAll(/characters cut/g)].length, 1);
  assert.ok(first.text.includes("diff --git a/test/a.test.js b/test/a.test.js\n") && first.text.includes("+line 3000 of test/a.test.js\n"));
  // when it is not enough, the tests keep a few lines and the others share the rest; the small file is still whole
  const tight = capDiffByFile(withTests, 20_000);
  assert.ok(tight.text.length <= 20_000);
  assert.ok(tight.text.includes(small));
  for (const path of ["src/a.js", "test/a.test.js", "src/z.js"]) assert.ok(tight.text.includes(`diff --git a/${path} b/${path}\n`));
  // under the cap, or not a diff of several files: as before
  assert.deepEqual(capDiffByFile(big, big.length), { text: big, cut: 0 });
  assert.deepEqual(capDiffByFile("x".repeat(5000), 1000), capDiff("x".repeat(5000), 1000));
  // more files than the cap can give a few lines each: one cut in the middle, still under the cap
  const many = Array.from({ length: 50 }, (_, i) => file(`src/f${i}.js`, 40)).join("");
  assert.ok(capDiffByFile(many, 5000).text.length <= 5000);
});

test("diff cap by file, through a whole turn: the small file changed between two long ones is in the diff the Worker gets", async () => {
  const project = repo();
  const t = await turn({ project, ...STRICT, during: () => {
    put(project, "src/a.js", lines(3300, "a rather long line of generated text number"));
    put(project, "src/m.js", "export const small = 1;\n");
    put(project, "src/z.js", lines(3300, "a rather long line of generated text number"));
  } });
  const e = t.evidence;
  assert.ok(e.diff_chars > DIFF_CAPS.strict && e.diff.length <= DIFF_CAPS.strict && e.diff_cut > 0);
  assert.ok(e.diff.includes("diff --git a/src/m.js b/src/m.js\n") && e.diff.includes("+export const small = 1;\n"), "the small file is whole");
  assert.deepEqual(e.files.map((f) => f.path), ["src/a.js", "src/m.js", "src/z.js"]);
});

test("diff cap: beginning and end kept, the middle replaced by one line that counts what went away", () => {
  assert.deepEqual(capDiff("short", 100), { text: "short", cut: 0 });
  const text = "HEAD" + "x".repeat(10_000) + "TAIL";
  const { text: capped, cut } = capDiff(text, 1000);
  assert.ok(capped.length <= 1000);
  assert.ok(capped.startsWith("HEADxxx") && capped.endsWith("xxxTAIL"));
  const marker = /\n\[… (\d+) characters cut …\]\n/.exec(capped);
  assert.equal(Number(marker[1]), cut);
  assert.equal(capped.length - marker[0].length + cut, text.length, "kept + cut = original");
});

test("hook events: channel tags, background tasks, exit code of a failed command", () => {
  assert.deepEqual(instructionTags(tag(12, 13)), ["12", "13"]);
  assert.deepEqual(instructionTags(`<channel instruction='7' source='x-passe-plat-y'>`), ["7"]);
  assert.deepEqual(instructionTags('<channel source="other" instruction="7"> <channel source="passe-plat"> instruction="9" passe-plat'), []);
  assert.deepEqual(instructionTags(undefined), []);

  assert.equal(tasksFinished({}), true);
  assert.equal(tasksFinished({ background_tasks: [] }), true);
  for (const s of ["completed", "complete", "done", "finished", "succeeded", "success", "failed", "error", "errored", "killed", "cancelled", "canceled", "stopped", "exited", "terminated", "timed_out", "timeout", "Completed", " KILLED "]) {
    assert.equal(tasksFinished({ background_tasks: [{ status: s }] }), true, s);
  }
  for (const t of [{ status: "running" }, { status: "pending" }, {}, { status: 3 }, null, "completed"]) {
    assert.equal(tasksFinished({ background_tasks: [{ status: "done" }, t] }), false, JSON.stringify(t));
  }

  const entry = (e) => (({ t, ...rest }) => rest)(commandEntry(e, 1));
  assert.deepEqual(entry(bash("s", "ls")), { command: "ls", exit: 0 });
  assert.deepEqual(entry(bash("s", "sleep 99", { tool_input: { command: "sleep 99", run_in_background: true } })), { command: "sleep 99", exit: null });
  assert.deepEqual(entry(bashFailed("s", "false", "Exit code 1\nboom")), { command: "false", failed: true, exit: 1 });
  assert.deepEqual(entry(bashFailed("s", "x", "Exit code 127")), { command: "x", failed: true, exit: 127 });
  assert.deepEqual(entry(bashFailed("s", "x", "boom\nExit code 2")), { command: "x", failed: true, exit: null }, "only the first line counts");
  assert.deepEqual(entry(bashFailed("s", "x", "interrupted by user", { is_interrupt: true })), { command: "x", failed: true, exit: null, interrupted: true });
  assert.deepEqual(entry(bashFailed("s", "x", undefined)), { command: "x", failed: true, exit: null });
});

test("data folder: CLAUDE_PLUGIN_DATA, else a folder under the home directory; never an unresolved placeholder", () => {
  assert.equal(dataDir({ CLAUDE_PLUGIN_DATA: "/var/data/x" }), "/var/data/x");
  for (const env of [{}, { CLAUDE_PLUGIN_DATA: "${CLAUDE_PLUGIN_DATA}" }, { CLAUDE_PLUGIN_DATA: "relative/dir" }]) {
    assert.match(dataDir(env), /[\\/]\.claude[\\/]plugins[\\/]data[\\/]passe-plat-local$/);
  }
});

// ------------------------------------------------------------------------------------- what a turn changed

test("clean tree: the diff is what the turn changed; the real index and the status are untouched", async () => {
  const project = repo();
  const head = git(project, "rev-parse", "HEAD").trim();
  const state = () => ({ index: readFileSync(join(project, ".git/index")), status: git(project, "--no-optional-locks", "status", "--porcelain") });

  const atInjection = state();
  const shot = await snapshot(project);
  assert.equal(shot.git, "ok");
  assert.match(shot.tree, /^[0-9a-f]{40}$/);
  assert.deepEqual(state(), atInjection, "a snapshot leaves the index and the status as they were");

  let beforeStop;
  const t = await turn({
    project, ...NORMAL,
    during: () => {
      put(project, "b.txt", "b\nadded by the turn\n");
      git(project, "add", "b.txt"); // staged by the turn: the index now differs from HEAD
      put(project, "src/new.js", "export const x = 1;\n"); // untracked
      beforeStop = state();
    },
  });
  assert.deepEqual(state(), beforeStop, "the collection at Stop leaves the index and the status as they were");
  // Counted in this file's own temporary folder: the snapshots above were made there, in this process and in
  // the hooks it started, and nobody else writes in it.
  assert.equal(tmpdir(), TMP);
  assert.deepEqual(readdirSync(TMP).filter((n) => n.startsWith("passe-plat-index-")), [], "no temporary index left behind");

  const e = t.evidence;
  assert.deepEqual({ v: e.v, instructions: e.instructions, requested: e.requested, requested_by: e.requested_by, ceiling: e.ceiling, applied: e.applied }, { v: 1, instructions: [12], requested: "normal", requested_by: { 12: "normal" }, ceiling: "normal", applied: "normal" });
  assert.equal("baseline" in e, false, "the starting point was taken at the start of the turn");
  assert.deepEqual({ git: e.git, branch: e.branch, head_before: e.head_before, head_after: e.head_after, commits: e.commits }, { git: "ok", branch: "master", head_before: head, head_after: head, commits: 0 });
  assert.equal("git_note" in e, false);
  assert.deepEqual({ files_changed: e.files_changed, insertions: e.insertions, deletions: e.deletions }, { files_changed: 2, insertions: 2, deletions: 0 });
  assert.deepEqual(e.files, [{ path: "b.txt", added: 1, deleted: 0 }, { path: "src/new.js", added: 1, deleted: 0 }]);
  assert.deepEqual(e.withheld, { secret: 0, binary: 0, tests: 0 });
  assert.match(e.diff, /^diff --git a\/b\.txt b\/b\.txt\n/);
  assert.match(e.diff, /\n\+added by the turn\n/);
  assert.match(e.diff, /diff --git a\/src\/new\.js b\/src\/new\.js\nnew file mode/);
  assert.equal(e.diff_chars, e.diff.length);
  assert.equal("diff_cut" in e, false);
  assert.equal("timed_out" in e, false);
  assert.ok(e.turn_ms >= 0 && e.turn_ms < 60_000);
  assert.deepEqual({ commands: e.commands, commands_failed: e.commands_failed, checks_run: e.checks_run, command_list: e.command_list }, { commands: 0, commands_failed: 0, checks_run: false, command_list: [] });
  assert.equal(loadRecord(t.sid, t.env), null, "the record is deleted once the evidence is sent");
  assert.deepEqual(readdirSync(join(t.env.CLAUDE_PLUGIN_DATA, "evidence")), []);
});

test("already modified tree: what was there before the turn is not in the diff, staged or not", async () => {
  const project = repo();
  put(project, "a.txt", lines(20).replace("line 1\n", "PREEXISTING unstaged edit\n"));
  put(project, "b.txt", "b\nPREEXISTING staged edit\n");
  git(project, "add", "b.txt");
  put(project, "old-untracked.txt", "PREEXISTING untracked file\n");
  const t = await turn({
    project, ...NORMAL,
    during: () => put(project, "a.txt", readFileSync(join(project, "a.txt"), "utf8").replace("line 20\n", "line 20 changed by the turn\n")),
  });
  const e = t.evidence;
  assert.deepEqual(e.files, [{ path: "a.txt", added: 1, deleted: 1 }]);
  assert.deepEqual({ files_changed: e.files_changed, insertions: e.insertions, deletions: e.deletions }, { files_changed: 1, insertions: 1, deletions: 1 });
  assert.match(e.diff, /\n-line 20\n\+line 20 changed by the turn\n/);
  assert.ok(!t.raw.includes("PREEXISTING"), "nothing of the earlier modifications leaves");
});

test("commit during the turn: commits are counted and the diff is still the whole turn", async () => {
  const project = repo();
  put(project, "b.txt", "b\nPREEXISTING\n"); // dirty before, and swept into the turn's first commit
  const head = git(project, "rev-parse", "HEAD").trim();
  const t = await turn({
    project, ...NORMAL,
    during: () => {
      put(project, "c.txt", "first commit of the turn\n");
      git(project, "add", "-A");
      git(project, "commit", "-q", "-m", "one");
      put(project, "c.txt", "first commit of the turn\nsecond commit of the turn\n");
      git(project, "commit", "-q", "-am", "two");
      put(project, "d.txt", "left uncommitted\n");
    },
  });
  const e = t.evidence;
  assert.equal(e.head_before, head);
  assert.equal(e.head_after, git(project, "rev-parse", "HEAD").trim());
  assert.notEqual(e.head_after, head);
  assert.equal(e.commits, 2);
  assert.deepEqual(e.files, [{ path: "c.txt", added: 2, deleted: 0 }, { path: "d.txt", added: 1, deleted: 0 }]);
  assert.match(e.diff, /\+second commit of the turn\n/);
  assert.match(e.diff, /\+left uncommitted\n/);
  assert.ok(!t.raw.includes("PREEXISTING"), "committing an earlier modification does not make it the turn's");
});

test("untracked file appears, git-ignored file does not; a repository without any commit works", async () => {
  const project = repo();
  const t = await turn({
    project, ...NORMAL,
    during: () => {
      put(project, "notes/new.md", "brand new\n");
      put(project, "ignored/big.txt", "IGNORED-CONTENT\n");
      put(project, "run.log", "IGNORED-CONTENT\n");
    },
  });
  assert.deepEqual(t.evidence.files, [{ path: "notes/new.md", added: 1, deleted: 0 }]);
  assert.match(t.evidence.diff, /\+brand new\n/);
  assert.ok(!t.raw.includes("IGNORED-CONTENT") && !t.raw.includes("run.log") && !t.raw.includes("ignored/"));

  const empty = dir("unborn");
  git(empty, "init", "-q", "-b", "trunk");
  const u = await turn({ project: empty, ...NORMAL, during: () => put(empty, "first.txt", "hello\n") });
  assert.deepEqual({ git: u.evidence.git, branch: u.evidence.branch, head_before: u.evidence.head_before, head_after: u.evidence.head_after, commits: u.evidence.commits }, { git: "ok", branch: "trunk", head_before: null, head_after: null, commits: 0 });
  assert.deepEqual(u.evidence.files, [{ path: "first.txt", added: 1, deleted: 0 }]);
});

test("odd file names are taken literally: leading dash, spaces, accents, pathspec magic, glob characters", async () => {
  const project = repo();
  const names = ["-rf", ":(top)magic.txt", "sp ace/é à.txt", "star*.txt", "starred.txt"];
  put(project, "starred.txt", "old\n");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "second");
  const t = await turn({ project, ...NORMAL, during: () => names.filter((n) => n !== "starred.txt").forEach((n) => put(project, n, `content of ${n}\n`)) });
  assert.deepEqual(t.evidence.files.map((f) => f.path).sort(), names.filter((n) => n !== "starred.txt").sort());
  assert.equal(t.evidence.diff.split("\n").filter((l) => l.startsWith("diff --git ")).length, 4, "one diff per changed file, and none for the file a glob would have matched");
  assert.ok(!t.evidence.diff.includes("starred.txt"));
});

test("secret file: counted and named with a flag, its content never leaves, at any level", async () => {
  const SECRET = "hunter2-TOP-SECRET-VALUE";
  const change = (project) => () => {
    put(project, ".env", `API_KEY=${SECRET}\n`);
    put(project, "deploy/wrangler.prod.toml", `account = "${SECRET}"\n`);
    put(project, "src/ok.js", "export const ok = true;\n");
  };
  for (const level of [NORMAL, STRICT]) {
    const project = repo();
    const t = await turn({ project, ...level, during: change(project) });
    const e = t.evidence;
    assert.deepEqual(e.withheld, { secret: 2, binary: 0, tests: 0 });
    assert.deepEqual(e.files, [
      { path: ".env", added: 1, deleted: 0, secret: true },
      { path: "deploy/wrangler.prod.toml", added: 1, deleted: 0, secret: true },
      { path: "src/ok.js", added: 1, deleted: 0 },
    ]);
    assert.match(e.diff, /^diff --git a\/src\/ok\.js b\/src\/ok\.js\n/);
    assert.ok(!e.diff.includes(".env") && !e.diff.includes("wrangler.prod"), "no trace of the secret files in the diff");
    assert.ok(!t.raw.includes(SECRET), "the secret string is nowhere in the posted body");
  }
  const project = repo();
  const light = await turn({ project, level: "strict", during: change(project) });
  assert.equal(light.evidence.applied, "light");
  assert.equal(light.evidence.files_changed, 3);
  assert.ok(!light.raw.includes(SECRET) && !JSON.stringify(light.evidence).includes(".env"));
});

test("binary file: counted and named with a flag, no content", async () => {
  const project = repo();
  const t = await turn({
    project, ...STRICT,
    during: () => {
      writeFileSync(join(project, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 0, 0xff, 0xfe, 0x42, 0x49, 0x4e]));
      writeFileSync(join(project, "secret.p12"), Buffer.from([0, 1, 2, 3, 0, 0xff]));
      put(project, "b.txt", "b\nc\n");
    },
  });
  const e = t.evidence;
  assert.deepEqual(e.files, [{ path: "b.txt", added: 1, deleted: 0 }, { path: "logo.png", binary: true }, { path: "secret.p12", binary: true, secret: true }]);
  assert.deepEqual(e.withheld, { secret: 1, binary: 1, tests: 0 }, "a file is withheld once, as a secret first");
  assert.deepEqual({ files_changed: e.files_changed, insertions: e.insertions, deletions: e.deletions }, { files_changed: 3, insertions: 1, deletions: 0 });
  assert.ok(!e.diff.includes("logo.png") && !e.diff.includes("Binary files") && !e.diff.includes("GIT binary patch"));
});

// ---------------------------------------------------------------------------------------------- levels

test("the three levels: light has no file name and no command; normal withholds tests and shortens commands; strict has both in full", async () => {
  const long = `npm test -- ${"very-long-argument ".repeat(30)}THE-END`;
  const run = async (level) => {
    const project = repo();
    return turn({
      project, ...level,
      during: () => {
        put(project, "src/feature.js", "export const feature = 1;\n");
        put(project, "test/feature.test.js", "assert(feature);\nassert(true);\n");
      },
      commands: ["ls src", long, bashFailed(null, "grep -r nothing .", "Exit code 1\n"), bashFailed(null, "sleep 600", "aborted", { is_interrupt: true })],
    });
  };

  const sent = await run({ level: "strict" }); // through the real hook: the whole posted body
  assert.deepEqual(sent.result, SILENT);
  const light = sent.evidence;
  assert.deepEqual(sent.call.body, { ...wire(sent.event), project_dir: sent.env.CLAUDE_PROJECT_DIR, evidence: light }, "the rest of the event is forwarded as before");
  assert.deepEqual({ requested: light.requested, ceiling: light.ceiling, applied: light.applied }, { requested: "strict", ceiling: "light", applied: "light" });
  assert.deepEqual(Object.keys(light).filter((k) => !LIGHT_KEYS.includes(k)), [], "light carries only the keys of the contract");
  assert.deepEqual({ files_changed: light.files_changed, insertions: light.insertions, deletions: light.deletions }, { files_changed: 2, insertions: 3, deletions: 0 });
  assert.deepEqual({ commands: light.commands, commands_failed: light.commands_failed, checks_run: light.checks_run }, { commands: 4, commands_failed: 2, checks_run: true });
  const serialized = JSON.stringify(light);
  for (const leak of ["feature", "src", "test/", ".js", "ls ", "npm", "grep", "sleep", "very-long", "diff --git", "assert"]) assert.ok(!serialized.includes(leak), `light leaks « ${leak} »`);

  const normal = (await run(NORMAL)).evidence;
  assert.deepEqual(normal.files, [{ path: "src/feature.js", added: 1, deleted: 0 }, { path: "test/feature.test.js", added: 2, deleted: 0, test: true }]);
  assert.deepEqual(normal.withheld, { secret: 0, binary: 0, tests: 1 });
  assert.match(normal.diff, /\+export const feature = 1;\n/);
  assert.ok(!normal.diff.includes("assert(") && !normal.diff.includes("feature.test.js"), "normal: no test file in the diff");
  assert.deepEqual(normal.command_list, [
    { command: "ls src", exit: 0 },
    { command: long.slice(0, 200), exit: 0 },
    { command: "grep -r nothing .", exit: 1 },
    { command: "sleep 600", exit: null, interrupted: true },
  ]);
  assert.equal(normal.command_list[1].command.length, 200);

  const strict = (await run(STRICT)).evidence;
  assert.deepEqual(strict.withheld, { secret: 0, binary: 0, tests: 0 });
  assert.deepEqual(strict.files, normal.files);
  assert.match(strict.diff, /diff --git a\/test\/feature\.test\.js b\/test\/feature\.test\.js\n/);
  assert.match(strict.diff, /\+assert\(feature\);\n/);
  assert.equal(strict.command_list[1].command, long, "strict: commands in full");
});

test("ceiling: a strict request gets light by default; the entry of the exact project raises or lowers it", async () => {
  // in-process, with an injected user settings file that says the same as the options in the environment
  const run = async (level, optionsFor) => {
    const project = repo();
    const sid = `sess-${++counter}`;
    const options = optionsFor(project);
    const env = envFor(project, optionEnv(options));
    await recordInjection(sid, { id: 12, evidence: level }, project, { env });
    await start(sid, [12], env);
    put(project, "src/x.js", "x\n");
    const e = await collectEvidence(stopEvent(sid, project), { env, settingsPath: settingsFile(options) });
    return [e.requested, e.ceiling, e.applied, "files" in e, "diff" in e];
  };
  assert.deepEqual(await run("strict", () => ({})), ["strict", "light", "light", false, false], "no option set");
  assert.deepEqual(await run("strict", () => ({ evidence_ceiling: "normal" })), ["strict", "normal", "normal", true, true]);
  assert.deepEqual(await run("light", () => ({ evidence_ceiling: "strict" })), ["light", "strict", "light", false, false], "the ceiling never raises a request");
  assert.deepEqual(await run(undefined, () => ({ evidence_ceiling: "strict" })), ["light", "strict", "light", false, false], "no level asked: light");
  // raised for this project only, as an array then as a plain string
  assert.deepEqual(await run("strict", (p) => ({ evidence_projects: [`${p}=strict`] })), ["strict", "strict", "strict", true, true]);
  assert.deepEqual(await run("strict", (p) => ({ evidence_projects: `/somewhere/else=strict\n${p}=normal` })), ["strict", "normal", "normal", true, true]);
  assert.deepEqual(await run("strict", (p) => ({ evidence_projects: `${p}-other=strict` })), ["strict", "light", "light", false, false], "another path");
  // lowered for this project only, in both serializations
  assert.deepEqual(await run("strict", (p) => ({ evidence_ceiling: "strict", evidence_projects: [`${p}=light`] })), ["strict", "light", "light", false, false]);
  assert.deepEqual(await run("strict", (p) => ({ evidence_ceiling: "strict", evidence_projects: `${p}=normal` })), ["strict", "normal", "normal", true, true]);
});

test("the environment alone cannot raise the level: through the real hook, options that say strict give what the user's settings file gives", async () => {
  const project = repo();
  // what a project could set through an `env` block: the option variables, and a home folder of its own
  const fakeHome = dir("fake-home");
  put(fakeHome, ".claude/settings.json", JSON.stringify({ pluginConfigs: { "passe-plat@passe-plat": { options: { evidence_ceiling: "strict", evidence_projects: [`${project}=strict`] } } } }));
  const env = {
    CLAUDE_PLUGIN_OPTION_EVIDENCE_CEILING: "strict", CLAUDE_PLUGIN_OPTION_EVIDENCE_PROJECTS: JSON.stringify([`${project}=strict`]),
    HOME: fakeHome, USERPROFILE: fakeHome, CLAUDE_CONFIG_DIR: join(fakeHome, ".claude"), XDG_CONFIG_HOME: fakeHome,
  };
  const t = await turn({ project, level: "strict", env, during: () => put(project, "src/x.js", "x\n") });
  assert.deepEqual(t.result, SILENT);
  // The child reads the settings file of the account, wherever HOME points. In these tests the account's home
  // is a folder that does not exist (helpers/account-home.mjs), never the fake home above: light.
  assert.equal(t.evidence.ceiling, "light");
  assert.equal(t.evidence.applied, "light");
  assert.deepEqual(Object.keys(t.evidence).filter((k) => !LIGHT_KEYS.includes(k)), []);
  // and in-process, with a settings file that has no entry: light
  const sid = "sess-env-only";
  const data = envFor(project, env);
  await recordInjection(sid, { id: 1, evidence: "strict" }, project, { env: data });
  await start(sid, [1], data);
  const e = await collectEvidence(stopEvent(sid, project), { env: data, settingsPath: join(scratch, "no-such-home", "settings.json") });
  assert.deepEqual([e.requested, e.ceiling, e.applied, "diff" in e], ["strict", "light", "light", false]);
});

test("the level is never read from the project: files of the repository cannot raise the ceiling", async () => {
  const project = repo();
  put(project, ".claude/settings.json", JSON.stringify({ pluginConfigs: { "passe-plat@passe-plat": { options: { evidence_ceiling: "strict" } } } }));
  put(project, ".claude/settings.local.json", JSON.stringify({ pluginConfigs: { "passe-plat@passe-plat": { options: { evidence_ceiling: "strict", evidence_projects: [`${project}=strict`] } } } }));
  const t = await turn({ project, level: "strict", during: () => put(project, "src/x.js", "x\n") });
  assert.deepEqual([t.evidence.ceiling, t.evidence.applied, "diff" in t.evidence], ["light", "light", false]);
});

test("diff cap: the cut is signalled and counted, head and tail kept", async () => {
  const project = repo();
  const t = await turn({ project, ...NORMAL, during: () => put(project, "big.txt", lines(4000, "a rather long line of generated text number")) });
  const e = t.evidence;
  assert.ok(e.diff_chars > 150_000);
  assert.ok(e.diff.length <= 60_000);
  const marker = /\n\[… (\d+) characters cut …\]\n/.exec(e.diff);
  assert.equal(Number(marker[1]), e.diff_cut);
  assert.equal(e.diff.length - marker[0].length + e.diff_cut, e.diff_chars);
  assert.ok(e.diff.startsWith("diff --git a/big.txt b/big.txt\n"));
  assert.ok(e.diff.endsWith("+a rather long line of generated text number 4000\n"));
  assert.deepEqual(e.files, [{ path: "big.txt", added: 4000, deleted: 0 }]);

  const strictProject = repo();
  const s = (await turn({ project: strictProject, ...STRICT, during: () => put(strictProject, "big.txt", lines(4000, "a rather long line of generated text number")) })).evidence;
  assert.equal(s.diff_chars, e.diff_chars);
  assert.ok(s.diff.length <= 150_000 && s.diff.length > 60_000);
  assert.equal(s.diff_cut, s.diff_chars - (s.diff.length - /\n\[… \d+ characters cut …\]\n/.exec(s.diff)[0].length));
});

// ------------------------------------------------------------------------------------- no git, no time

test("directory without git, and git missing: the evidence says so, with the command facts, and no error", async () => {
  const plain = dir("plain");
  const t = await turn({ project: plain, ...NORMAL, during: () => put(plain, "x.txt", "x\n"), commands: ["npm test", bashFailed(null, "false", "Exit code 3")] });
  const e = t.evidence;
  assert.deepEqual({ git: e.git, git_note: e.git_note }, { git: "not-a-repo", git_note: "not a git repository" });
  assert.deepEqual({ commands: e.commands, commands_failed: e.commands_failed, checks_run: e.checks_run }, { commands: 2, commands_failed: 1, checks_run: true });
  assert.deepEqual(e.command_list, [{ command: "npm test", exit: 0 }, { command: "false", exit: 3 }]);
  assert.deepEqual(e.withheld, { secret: 0, binary: 0, tests: 0 });
  for (const k of ["branch", "head_before", "head_after", "commits", "files_changed", "files", "diff", "timed_out"]) assert.equal(k in e, false, k);
  assert.ok(!JSON.stringify(e).includes(plain), "no path in the note");

  // git missing: the PATH the hook runs with holds nothing
  const project = repo();
  const nowhere = dir("empty-path");
  const m = await turn({ project, ...NORMAL, env: { PATH: nowhere }, during: () => put(project, "x.txt", "x\n"), commands: ["ls"] });
  assert.deepEqual({ git: m.evidence.git, git_note: m.evidence.git_note, commands: m.evidence.commands }, { git: "no-git", git_note: "git is not installed", commands: 1 });
  assert.equal("diff" in m.evidence, false);

  // through the real hooks: silent, exit 0, the event goes out with what is known
  for (const [where, env, state] of [[plain, {}, "not-a-repo"], [project, { PATH: nowhere }, "no-git"]]) {
    const h = await turn({ project: where, level: "strict", env, commands: ["ls"] });
    assert.deepEqual(h.result, SILENT);
    assert.deepEqual([h.evidence.git, h.evidence.commands, h.call.body.last_assistant_message], [state, 1, "RAPPORT FINAL fait"]);
  }

  // a folder that no longer exists
  const gone = await snapshot(join(scratch, "never-created"));
  assert.deepEqual(gone, { git: "error", note: "directory not found" });
});

test("time budget exceeded: timed_out, what was collected is sent, exit 0, the event is still forwarded", async () => {
  const project = repo();
  const t = await turn({ project, level: "normal", stopEnv: { PASSE_PLAT_EVIDENCE_BUDGET_MS: "1" }, during: () => put(project, "x.txt", "x\n"), commands: ["npm test"] });
  assert.deepEqual(t.result, SILENT);
  const e = t.evidence;
  assert.equal(e.timed_out, true);
  assert.deepEqual({ git: e.git, git_note: e.git_note }, { git: "error", git_note: "timed out" });
  assert.deepEqual({ commands: e.commands, checks_run: e.checks_run, instructions: e.instructions }, { commands: 1, checks_run: true, instructions: [12] });
  assert.equal(t.call.body.last_assistant_message, "RAPPORT FINAL fait");
  assert.equal(loadRecord(t.sid, t.env), null);
  const n = await turn({ project, ...NORMAL, stopEnv: { PASSE_PLAT_EVIDENCE_BUDGET_MS: "1" }, commands: ["npm test"] });
  assert.deepEqual([n.evidence.timed_out, n.evidence.applied, n.evidence.command_list, n.evidence.withheld, "diff" in n.evidence], [true, "normal", [{ command: "npm test", exit: 0 }], { secret: 0, binary: 0, tests: 0 }, false]);

  // no time at all
  const sid = "sess-budget";
  const env = envFor(project);
  await recordInjection(sid, { id: 5, evidence: "light" }, project, { env });
  await start(sid, [5], env);
  const zero = await collectEvidence(stopEvent(sid, project), { env, budgetMs: 0 });
  assert.deepEqual({ timed_out: zero.timed_out, git: zero.git, commands: zero.commands }, { timed_out: true, git: "error", commands: 0 });
});

test("a Worker that refuses the body with evidence still gets the event, without it", async () => {
  const project = repo();
  refuseEvidence = 413;
  try {
    const t = await turn({ project, level: "normal", during: () => put(project, "x.txt", "x\n") });
    assert.deepEqual(t.result, SILENT);
    const [first, second] = posted(t.sid);
    assert.ok(first.body.evidence);
    assert.equal(second.raw, JSON.stringify({ ...wire(t.event), project_dir: project }));
  } finally {
    refuseEvidence = 0;
  }
});

test("the hook never fails the session: an unreadable record or a broken data folder forwards the event without evidence", async () => {
  const project = repo();
  const env = envFor(project);
  const sid = "sess-broken";
  await recordInjection(sid, { id: 1 }, project, { env });
  writeFileSync(paths(sid, env).record, "{ not json");
  const event = stopEvent(sid, project);
  assert.deepEqual(await hook("forward.mjs", ["hook"], event, env), SILENT);
  assert.equal(posted(sid).at(-1).raw, JSON.stringify({ ...wire(event), project_dir: project }));

  const file = join(dir("x"), "a-file");
  writeFileSync(file, "");
  const blocked = { ...env, CLAUDE_PLUGIN_DATA: file }; // the data folder is a file: nothing can be written
  for (const e of [{ session_id: "sess-blocked", hook_event_name: "UserPromptSubmit", prompt: tag(1) }, stopEvent("sess-blocked", project), { session_id: "sess-blocked", hook_event_name: "SessionEnd" }]) {
    assert.deepEqual(await hook("forward.mjs", ["hook"], e, blocked), SILENT);
    assert.equal(posted("sess-blocked", e.hook_event_name).at(-1).raw, JSON.stringify({ ...wire(e), project_dir: project }));
  }
  assert.deepEqual(await hook("command-log.mjs", [], bash("sess-blocked", "ls"), blocked), SILENT);
  for (const input of [promptEvent("sess-blocked", [1]), promptEvent("sess-blocked", []), "not json", "null", "{}"]) {
    assert.deepEqual(await hook("turn-start.mjs", [], input, blocked), SILENT);
    assert.deepEqual(await hook("turn-start.mjs", [], input, env), SILENT);
  }
  assert.deepEqual(await hook("command-log.mjs", [], "not json", env), SILENT);
});

// --------------------------------------------------------------------------------------- life of a record

test("project folder below the git root: the diff is there, with paths from the top level", async () => {
  const top = repo();
  put(top, "app/a.txt", "one\n");
  put(top, "lib/l.txt", "one\n");
  git(top, "add", "-A");
  git(top, "commit", "-q", "-m", "second");
  const project = join(top, "app");
  const index = () => readFileSync(join(top, ".git/index"));
  const before = index();
  const t = await turn({
    project, ...NORMAL,
    during: () => {
      put(top, "app/a.txt", "one\ntwo from the turn\n");
      put(top, "app/sub/new.txt", "new in the project folder\n");
      put(top, "lib/l.txt", "one\noutside the project folder\n");
    },
  });
  const e = t.evidence;
  assert.equal(e.git, "ok");
  assert.deepEqual(e.files, [{ path: "app/a.txt", added: 1, deleted: 0 }, { path: "app/sub/new.txt", added: 1, deleted: 0 }, { path: "lib/l.txt", added: 1, deleted: 0 }]);
  for (const line of ["diff --git a/app/a.txt b/app/a.txt\n", "+two from the turn\n", "+new in the project folder\n", "diff --git a/lib/l.txt b/lib/l.txt\n", "+outside the project folder\n"]) assert.ok(e.diff.includes(line), line);
  assert.equal(e.diff_chars, e.diff.length);
  assert.deepEqual(index(), before, "the real index is untouched from a subfolder too");
  // the ceiling of a project is matched on the project folder, not on the top level
  assert.equal(settingsCeiling(project, settingsFile({ evidence_projects: [`${project}=strict`] })), "strict");
  assert.equal(settingsCeiling(project, settingsFile({ evidence_projects: [`${top}=strict`] })), "light");
});

test("a prompt the user typed ends the evidence of an open turn: after a Stop that waited for a background task, and after a crash", async () => {
  const project = repo();
  const dataFiles = (env) => readdirSync(join(env.CLAUDE_PLUGIN_DATA, "evidence"));

  // remote turn -> Stop with a running task (record kept) -> the user types -> closing Stop: no evidence
  const env = envFor(project);
  const sid = "sess-typed";
  await recordInjection(sid, { id: 80, evidence: "strict" }, project, { env });
  await start(sid, [80], env);
  put(project, "b.txt", "b\nremote turn\n");
  await hook("command-log.mjs", [], bash(sid, "sleep 60 &"), env);
  await hook("forward.mjs", ["hook"], stopEvent(sid, project, { background_tasks: [{ status: "running" }] }), env);
  assert.ok(loadRecord(sid, env).turn, "kept for the next Stop");
  await recordInjection(sid, { id: 81, evidence: "normal" }, project, { env }); // arrives meanwhile, not started
  // the forwarder leaves the record alone on UserPromptSubmit, whatever the prompt
  for (const ids of [[], [80], [81]]) await hook("forward.mjs", ["hook"], promptEvent(sid, ids), env);
  assert.deepEqual([loadRecord(sid, env).turn.instructions, loadRecord(sid, env).queued.map((q) => q.id)], [[80], [81]]);
  await start(sid, [80], env); // the tag of the open turn again: nothing changes
  assert.deepEqual(loadRecord(sid, env).turn.instructions, [80]);

  await start(sid, [], env); // the user types a prompt
  const left = loadRecord(sid, env);
  assert.deepEqual([left.turn, left.queued.map((q) => q.id), dataFiles(env).length], [undefined, [81], 1], "turn and log gone, the instruction that has not started stays");
  put(project, "typed.txt", "from the turn the user typed\n");
  await hook("command-log.mjs", [], bash(sid, "echo typed turn"), env);
  const closing = stopEvent(sid, project, { background_tasks: [{ status: "completed" }] });
  assert.deepEqual(await hook("forward.mjs", ["hook"], closing, env), SILENT);
  assert.equal(posted(sid).at(-1).raw, JSON.stringify({ ...wire(closing), project_dir: project }), "no evidence for a turn the user started");
  // the instruction still queued gets its own turn, which starts after the typed one
  await start(sid, [81], env);
  put(project, "c.txt", "turn of 81\n");
  await hook("forward.mjs", ["hook"], stopEvent(sid, project), env);
  const e = posted(sid).at(-1).body.evidence;
  assert.deepEqual([e.instructions, e.files_changed, e.commands], [[81], 1, 0], "neither the typed turn's file nor its command");
  assert.deepEqual(dataFiles(env), []);

  // a session resumed after a crash: the turn was started, no Stop ever came, the user types
  const env2 = envFor(project);
  const crashed = "sess-crashed";
  await recordInjection(crashed, { id: 82, evidence: "strict" }, project, { env: env2 });
  await start(crashed, [82], env2);
  await hook("command-log.mjs", [], bash(crashed, "ls"), env2);
  assert.equal(await turnStart(crashed, "a prompt with <channel source=\"plugin:passe-plat:relay\" instruction=\"999\"> an unknown number", { env: env2 }), "ended");
  assert.deepEqual(dataFiles(env2), [], "nothing queued: record and log deleted");
  const stop = stopEvent(crashed, project);
  await hook("forward.mjs", ["hook"], stop, env2);
  assert.equal(posted(crashed).at(-1).raw, JSON.stringify({ ...wire(stop), project_dir: project }));
  // and a typed prompt with nothing started changes nothing
  await recordInjection(crashed, { id: 83 }, project, { env: env2 });
  assert.equal(await turnStart(crashed, "typed", { env: env2 }), "none");
  assert.deepEqual(loadRecord(crashed, env2).queued.map((q) => q.id), [83]);
  assert.equal(await turnStart("sess-unknown", `typed, quoting ${tag(83)}`, { env: env2 }), "none", "a quoted tag in a session nothing is recorded for");
  // the channel's own prompt (it starts with the tag) for an instruction nothing is recorded for: the turn is
  // marked, without a starting point, and what another instruction has queued keeps its own
  assert.equal(await turnStart(crashed, tag(84), { env: env2 }), "unrecorded");
  const marked = loadRecord(crashed, env2);
  assert.deepEqual([marked.turn.instructions, marked.turn.unrecorded, "baseline" in marked.turn], [["84"], true, false]);
  assert.deepEqual([marked.queued.map((q) => q.id), marked.baseline.git], [[83], "ok"], "the queued instruction keeps its injection-time starting point");
  assert.equal(await turnStart(crashed, tag(84), { env: env2 }), "none", "the same prompt again changes nothing");
  const unrecorded = await collectEvidence(stopEvent(crashed, project), { env: env2 });
  assert.deepEqual([unrecorded.instructions, unrecorded.git, unrecorded.git_note, unrecorded.applied], [[84], "error", NO_START_NOTE, "light"]);
  assert.equal(await turnStart(crashed, tag(83), { env: env2 }), "started", "and the recorded one still starts its own turn");
  assert.equal((await collectEvidence(stopEvent(crashed, project), { env: env2 })).git, "ok");
});

test("turn start is synchronous: what is edited once the hook has returned is always in the diff; a refresh out of time keeps the injection-time starting point and says so", async () => {
  const project = repo();
  const t = await turn({
    project, ...NORMAL,
    during: ({ sid, env }) => {
      // the hook has returned: the record already holds the refreshed starting point
      const { turn: started } = loadRecord(sid, env);
      assert.deepEqual([started.baseline.git, started.baseline_from, started.requested_by], ["ok", undefined, { 12: "normal" }]);
      put(project, "b.txt", "b\nfirst edit of the turn, right away\n");
    },
  });
  assert.match(t.evidence.diff, /\+first edit of the turn, right away\n/);
  assert.equal("baseline" in t.evidence, false);

  // the refresh does not finish in its budget
  const env = envFor(project);
  const sid = "sess-slow-start";
  await recordInjection(sid, { id: 90, evidence: "normal" }, project, { env });
  const injected = loadRecord(sid, env).baseline.tree;
  put(project, "waiting.txt", "written between the injection and the start\n");
  await start(sid, [90], { ...env, PASSE_PLAT_EVIDENCE_BUDGET_MS: "1" });
  const started = loadRecord(sid, env).turn;
  assert.deepEqual([started.baseline.tree, started.baseline_from], [injected, "injection"]);
  put(project, "c.txt", "from the turn\n");
  const options = { evidence_ceiling: "normal" };
  const e = await collectEvidence(stopEvent(sid, project), { env: { ...env, ...optionEnv(options) }, settingsPath: settingsFile(options) });
  assert.equal(e.baseline, "injection");
  assert.deepEqual(e.files.map((f) => f.path), ["c.txt", "waiting.txt"], "what changed since the injection is included, and announced");
  // at light too, through the real hook
  const l = await turn({ project, level: "light", startEnv: { PASSE_PLAT_EVIDENCE_BUDGET_MS: "0" }, during: () => put(project, "d.txt", "d\n") });
  assert.deepEqual([l.evidence.baseline, l.evidence.files_changed, l.evidence.git], ["injection", 1, "ok"]);
});

test("an instruction recorded while the evidence is collected is not lost", async () => {
  const project = repo();
  const env = envFor(project);
  const sid = "sess-meanwhile";
  await recordInjection(sid, { id: 8, evidence: "light" }, project, { env });
  await recordInjection(sid, { id: 9, evidence: "strict" }, project, { env });
  await start(sid, [8, 9], env);
  put(project, "b.txt", "b\nturn\n");
  const collecting = collectEvidence(stopEvent(sid, project), { env }); // has read the record, now waits for git
  const file = paths(sid, env).record;
  const record = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...record, queued: [...record.queued, { id: 10, requested: "normal", at: Date.now() }] })); // the relay, meanwhile
  const e = await collecting;
  assert.deepEqual([e.instructions, e.requested, e.requested_by], [[8, 9], "strict", { 8: "light", 9: "strict" }], "one evidence, the highest level, and who asked for what");
  const left = loadRecord(sid, env);
  assert.deepEqual([left.queued.map((q) => q.id), left.turn], [[10], undefined], "only the closed turn was removed");
  await start(sid, [10], env);
  const e2 = await collectEvidence(stopEvent(sid, project), { env });
  assert.deepEqual([e2.instructions, e2.requested_by], [[10], { 10: "normal" }]);
  assert.equal(loadRecord(sid, env), null);
});

test("Stop of a session with no record is forwarded byte for byte as before", async () => {
  const project = repo();
  const env = envFor(project);
  const event = JSON.stringify({ session_id: "sess-local", cwd: project, hook_event_name: "Stop", last_assistant_message: "RAPPORT FINAL é", background_tasks: [] });
  assert.deepEqual(await hook("forward.mjs", ["hook"], event, env), SILENT);
  assert.equal(posted("sess-local").at(-1).raw, JSON.stringify({ ...wire(JSON.parse(event)), project_dir: project }));
  const { CLAUDE_PROJECT_DIR, ...noDir } = env;
  assert.deepEqual(await hook("forward.mjs", ["hook"], event, noDir), SILENT);
  assert.equal(posted("sess-local").at(-1).raw, event, "without a project folder: the very bytes received");
  // a local prompt that quotes the tag, with no record, changes nothing either
  const prompt = { session_id: "sess-local", hook_event_name: "UserPromptSubmit", prompt: tag(99) };
  assert.deepEqual(await hook("forward.mjs", ["hook"], prompt, env), SILENT);
  assert.equal(posted("sess-local", "UserPromptSubmit").at(-1).raw, JSON.stringify({ ...wire(prompt), project_dir: project }));
  assert.equal(existsSync(join(env.CLAUDE_PLUGIN_DATA, "evidence")), false, "nothing written for a session without a remote instruction");
  // other routes never carry evidence
  await recordInjection("sess-idle", { id: 3 }, project, { env });
  await start("sess-idle", [3], env);
  const idle = stopEvent("sess-idle", project, { hook_event_name: "Notification" });
  await hook("forward.mjs", ["hook/idle"], idle, env);
  assert.equal(calls.findLast((c) => c.path === "/hook/idle").raw, JSON.stringify({ ...wire(idle), project_dir: project }));
  assert.ok(loadRecord("sess-idle", env)?.turn);
});

test("command log: written only when a record exists; commands before the turn starts are not the turn's", async () => {
  const project = repo();
  const env = envFor(project);
  const sid = "sess-log";
  assert.deepEqual(await hook("command-log.mjs", [], bash(sid, "echo before any instruction"), env), SILENT);
  assert.equal(existsSync(join(env.CLAUDE_PLUGIN_DATA, "evidence")), false, "no record: nothing is written");

  await recordInjection(sid, { id: 21, evidence: "strict" }, project, { env: { ...env } });
  await hook("command-log.mjs", [], bash(sid, "echo of the turn that was still running"), env);
  await hook("command-log.mjs", [], { ...bash(sid, "not a shell command"), tool_name: "Write" }, env);
  await hook("command-log.mjs", [], bash("sess-someone-else", "echo other session"), env);
  assert.deepEqual(readdirSync(join(env.CLAUDE_PLUGIN_DATA, "evidence")).sort(), [paths(sid, env).log, paths(sid, env).record].map((p) => p.split("/").pop()).sort());
  await new Promise((r) => setTimeout(r, 15));

  await start(sid, [21], env);
  await hook("command-log.mjs", [], bash(sid, "cargo check"), env);
  await hook("command-log.mjs", [], bashFailed(sid, "exit 7", "Exit code 7\nstderr text"), env);
  await hook("command-log.mjs", [], bash(sid, "npm run dev", { tool_input: { command: "npm run dev", run_in_background: true } }), env);
  const e = await collectEvidence(stopEvent(sid, project), { env: { ...env, ...optionEnv({ evidence_ceiling: "strict" }) }, settingsPath: settingsFile({ evidence_ceiling: "strict" }) });
  assert.deepEqual(e.command_list, [{ command: "cargo check", exit: 0 }, { command: "exit 7", exit: 7 }, { command: "npm run dev", exit: null }]);
  assert.deepEqual({ commands: e.commands, commands_failed: e.commands_failed, checks_run: e.checks_run }, { commands: 3, commands_failed: 1, checks_run: true });
  assert.deepEqual(readdirSync(join(env.CLAUDE_PLUGIN_DATA, "evidence")), [], "record and log deleted");
});

test("a Stop with an unfinished background task, or before the turn started, keeps the record; the next Stop sends the evidence", async () => {
  const project = repo();
  const env = envFor(project);
  const sid = "sess-bg";
  await recordInjection(sid, { id: 40, evidence: "normal" }, project, { env });

  // the Stop of the turn that was running when the instruction arrived: not started yet
  const early = stopEvent(sid, project);
  await hook("forward.mjs", ["hook"], early, env);
  assert.equal(posted(sid).at(-1).raw, JSON.stringify({ ...wire(early), project_dir: project }));
  assert.equal(loadRecord(sid, env).queued.length, 1);

  put(project, "stale.txt", "written while the instruction waited\n");
  await start(sid, [40], env);
  const started = loadRecord(sid, env);
  assert.deepEqual([started.queued, started.turn.instructions, started.turn.baseline.git], [[], [40], "ok"]);
  put(project, "b.txt", "b\nfrom the turn\n");
  await hook("command-log.mjs", [], bash(sid, "sleep 5 &"), env);

  for (const tasks of [[{ id: "t1", status: "running" }], [{ id: "t1", status: "completed" }, { id: "t2" }]]) {
    const waiting = stopEvent(sid, project, { background_tasks: tasks });
    assert.deepEqual(await hook("forward.mjs", ["hook"], waiting, env), SILENT);
    assert.equal(posted(sid).at(-1).raw, JSON.stringify({ ...wire(waiting), project_dir: project }), "no evidence while a task runs");
    assert.ok(loadRecord(sid, env)?.turn, "the record is kept");
  }

  const done = stopEvent(sid, project, { background_tasks: [{ id: "t1", status: "completed" }, { id: "t2", status: "Killed" }] });
  await hook("forward.mjs", ["hook"], done, env);
  const e = posted(sid).at(-1).body.evidence;
  assert.deepEqual([e.files_changed, e.insertions], [1, 1], "the starting point was refreshed when the turn started: the file written while waiting is not counted");
  assert.deepEqual([e.instructions, e.commands, "baseline" in e], [[40], 1, false]);
  assert.equal(loadRecord(sid, env), null);

  const next = stopEvent(sid, project);
  await hook("forward.mjs", ["hook"], next, env);
  assert.equal(posted(sid).at(-1).raw, JSON.stringify({ ...wire(next), project_dir: project }), "evidence is sent once");
});

test("several instructions share one record; one injected during a turn waits for its own", async () => {
  const project = repo();
  const env = envFor(project);
  const sid = "sess-many";
  const first = await recordInjection(sid, { id: 12, evidence: "light" }, project, { env });
  put(project, "between.txt", "between two injections\n");
  await recordInjection(sid, { id: 13, evidence: "normal" }, project, { env });
  await recordInjection(sid, { id: 13, evidence: "normal" }, project, { env });
  const record = loadRecord(sid, env);
  assert.deepEqual(record.queued.map((q) => [q.id, q.requested]), [[12, "light"], [13, "normal"]]);
  assert.equal(record.baseline.tree, first.baseline.tree, "first starting point kept");

  await start(sid, [12, 13], env);
  await recordInjection(sid, { id: 14, evidence: "strict" }, project, { env }); // arrives while the turn runs
  put(project, "b.txt", "b\nturn of 12 and 13\n");
  await hook("forward.mjs", ["hook"], stopEvent(sid, project), env);
  const e = posted(sid).at(-1).body.evidence;
  assert.deepEqual([e.instructions, e.requested, e.requested_by, e.applied, e.files_changed], [[12, 13], "normal", { 12: "light", 13: "normal" }, "light", 1]);
  const left = loadRecord(sid, env);
  assert.deepEqual([left.queued.map((q) => q.id), left.turn], [[14], undefined]);

  await start(sid, [14], env);
  put(project, "c.txt", "turn of 14\n");
  await hook("forward.mjs", ["hook"], stopEvent(sid, project), env);
  const e2 = posted(sid).at(-1).body.evidence;
  assert.deepEqual([e2.instructions, e2.requested, e2.requested_by, e2.files_changed], [[14], "strict", { 14: "strict" }, 1]);
  assert.equal(loadRecord(sid, env), null);
});

test("Interrupt, StopFailure and SessionEnd delete the record and the log and send no evidence; a record older than 24 h is stale", async () => {
  const project = repo();
  for (const name of ["Interrupt", "StopFailure", "SessionEnd"]) {
    const env = envFor(project);
    const sid = `sess-${name}`;
    await recordInjection(sid, { id: 50, evidence: "strict" }, project, { env });
    await start(sid, [50], env);
    await hook("command-log.mjs", [], bash(sid, "ls"), env);
    assert.equal(readdirSync(join(env.CLAUDE_PLUGIN_DATA, "evidence")).length, 2);
    const event = { session_id: sid, cwd: project, hook_event_name: name };
    assert.deepEqual(await hook("forward.mjs", ["hook"], event, env), SILENT);
    assert.equal(posted(sid, name).at(-1).raw, JSON.stringify({ ...wire(event), project_dir: project }));
    assert.deepEqual(readdirSync(join(env.CLAUDE_PLUGIN_DATA, "evidence")), []);
    const later = stopEvent(sid, project);
    await hook("forward.mjs", ["hook"], later, env);
    assert.equal("evidence" in posted(sid).at(-1).body, false);
  }

  const env = envFor(project);
  const sid = "sess-stale";
  await recordInjection(sid, { id: 60, evidence: "strict" }, project, { env });
  await start(sid, [60], env);
  await hook("command-log.mjs", [], bash(sid, "ls"), env);
  const file = paths(sid, env).record;
  const record = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(record.turn);
  writeFileSync(file, JSON.stringify({ ...record, updated_at: Date.now() - 25 * 60 * 60 * 1000 }));
  const event = stopEvent(sid, project);
  await hook("forward.mjs", ["hook"], event, env);
  assert.equal(posted(sid).at(-1).raw, JSON.stringify({ ...wire(event), project_dir: project }), "a stale record gives no evidence");
  assert.deepEqual(readdirSync(join(env.CLAUDE_PLUGIN_DATA, "evidence")), [], "and it is deleted with its log");
});

// ------------------------------------------------------------------------------------------------ relay

const until = async (fn, what) => {
  for (let i = 0; i < 150; i++) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.fail(`timeout: ${what}`);
};

function relay(env) {
  const child = spawn(process.execPath, [...ISOLATE, `${root}server/relay.mjs`], { env: { PATH: process.env.PATH, ...HOME, RELAY_URL: base, RELAY_HOOK_TOKEN: TOKEN, RELAY_POLL_MS: "100", ...env }, stdio: ["pipe", "pipe", "pipe"] });
  children.add(child);
  child.on("exit", () => children.delete(child));
  const out = [];
  let stderr = "";
  createInterface({ input: child.stdout }).on("line", (l) => out.push(JSON.parse(l)));
  child.stderr.on("data", (d) => (stderr += d));
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  let id = 0;
  const request = async (method, params) => {
    const mine = ++id;
    send({ id: mine, method, params });
    return until(() => out.find((m) => m.id === mine), `response to ${method}`);
  };
  const start = async (sid) => {
    await request("initialize", { protocolVersion: "2025-11-25" });
    send({ method: "notifications/initialized" });
    await request("tools/call", { name: "bind_session", arguments: { session_id: sid, permission_mode: "default" } });
  };
  const events = () => out.filter((m) => m.method === "notifications/claude/channel");
  return { start, events, stderr: () => stderr, stop: () => new Promise((r) => (child.on("exit", r), child.stdin.end())) };
}

test("relay: records the starting point before injecting; an older Worker's /pull means light; end to end with the hooks", async () => {
  const project = repo();
  const env = envFor(project);
  const sid = "sess-relay";
  const r = relay({ CLAUDE_PROJECT_DIR: project, CLAUDE_PLUGIN_DATA: env.CLAUDE_PLUGIN_DATA });
  await r.start(sid);
  put(project, "b.txt", "b\nPREEXISTING\n");
  queue.instructions.push({ id: 31, text: "first", evidence: "strict" }, { id: 32, text: "second, old Worker shape" });
  await until(() => r.events().length === 2, "two channel events");
  assert.deepEqual(r.events().map((e) => e.params), [{ content: "first", meta: { instruction: "31" } }, { content: "second, old Worker shape", meta: { instruction: "32" } }], "the notification is unchanged");
  const record = loadRecord(sid, env);
  assert.deepEqual(record.queued.map((q) => [q.id, q.requested]), [[31, "strict"], [32, "light"]]);
  assert.equal(record.dir, project);
  assert.equal(record.baseline.git, "ok");
  assert.equal(record.baseline.head, git(project, "rev-parse", "HEAD").trim());
  assert.match(record.baseline.tree, /^[0-9a-f]{40}$/);
  assert.equal(git(project, "cat-file", "-t", record.baseline.tree).trim(), "tree");
  assert.ok(git(project, "ls-tree", "-r", "--name-only", record.baseline.tree).includes("b.txt"));
  assert.equal(git(project, "--no-optional-locks", "status", "--porcelain"), " M b.txt\n", "the relay did not stage anything");

  await start(sid, [31], env);
  put(project, "src/done.js", "done\n");
  await hook("command-log.mjs", [], bash(sid, "node --test"), env);
  const strict = { env: { ...env, ...optionEnv({ evidence_ceiling: "strict" }) }, settingsPath: settingsFile({ evidence_ceiling: "strict" }) };
  const e = await collectEvidence(stopEvent(sid, project), strict);
  assert.deepEqual([e.instructions, e.requested, e.applied, e.files, e.checks_run], [[31], "strict", "strict", [{ path: "src/done.js", added: 1, deleted: 0 }], true]);
  assert.deepEqual(loadRecord(sid, env).queued.map((q) => q.id), [32], "the instruction that has not started keeps its record");
  await r.stop();

  // an older Worker: no level at all -> light, whatever the ceiling
  const old = "sess-relay-old";
  const r2 = relay({ CLAUDE_PROJECT_DIR: project, CLAUDE_PLUGIN_DATA: env.CLAUDE_PLUGIN_DATA });
  await r2.start(old);
  queue.instructions.push({ id: 33, text: "from an older Worker" });
  await until(() => r2.events().length === 1, "channel event");
  await start(old, [33], env);
  const light = await collectEvidence(stopEvent(old, project), strict);
  assert.deepEqual([light.instructions, light.requested, light.ceiling, light.applied, "files" in light], [[33], "light", "strict", "light", false]);
  await r2.stop();
});

test("relay: still injects when the directory is not a repository, does not exist, or the data folder cannot be written", async () => {
  const plain = dir("plain");
  const data = dir("data");
  const cases = [
    { sid: "sess-plain", env: { CLAUDE_PROJECT_DIR: plain, CLAUDE_PLUGIN_DATA: data }, git: "not-a-repo" },
    { sid: "sess-nowhere", env: { CLAUDE_PROJECT_DIR: join(scratch, "does", "not", "exist"), CLAUDE_PLUGIN_DATA: data }, git: "error" },
  ];
  for (const c of cases) {
    const r = relay(c.env);
    await r.start(c.sid);
    queue.instructions.push({ id: 70, text: "go", evidence: "normal" });
    const [event] = await until(() => r.events().length && r.events(), "channel event");
    assert.deepEqual(event.params, { content: "go", meta: { instruction: "70" } });
    assert.equal(loadRecord(c.sid, { CLAUDE_PLUGIN_DATA: data }).baseline.git, c.git);
    await r.stop();
  }
  const file = join(dir("x"), "a-file");
  writeFileSync(file, "");
  const r = relay({ CLAUDE_PROJECT_DIR: plain, CLAUDE_PLUGIN_DATA: file });
  await r.start("sess-nodata");
  queue.instructions.push({ id: 71, text: "go anyway" });
  await until(() => r.events().length, "channel event");
  assert.match(r.stderr(), /instruction 71: no starting point recorded/);
  assert.ok(!r.stderr().includes(file), "no path in the log line");
  await r.stop();
});

test("a sub-agent return or a task notice in the middle of a turn does not end it; a stale turn is dropped, not joined", async () => {
  const project = repo();
  const settings = settingsFile({ evidence_ceiling: "strict" });
  const env = { ...envFor(project), ...optionEnv({ evidence_ceiling: "strict" }) };

  // a turn that uses a sub-agent keeps its evidence
  const sid = "sess-subagent";
  await recordInjection(sid, { id: 90, evidence: "normal" }, project, { env });
  assert.equal(await turnStart(sid, tag(90), { env }), "started");
  put(project, "b.txt", "b\nby the remote turn\n");
  assert.equal(await turnStart(sid, '<agent-message from="worker-impl">done</agent-message>', { env }), "none");
  assert.equal(await turnStart(sid, "<task-notification>\n<status>completed</status>\n</task-notification>", { env }), "none");
  // a technical prompt that quotes the tag of another instruction, or of the current one, is still technical
  assert.equal(await turnStart(sid, `<agent-message from="verifier">the tests use ${tag(11)} as a sample</agent-message>`, { env }), "none");
  assert.equal(await turnStart(sid, `<task-notification>\n<summary>grep found ${tag(90)}</summary>\n</task-notification>`, { env }), "none");
  assert.deepEqual(loadRecord(sid, env).turn.instructions, [90]);
  let ev = await collectEvidence(stopEvent(sid, project), { env, settingsPath: settings });
  assert.deepEqual(ev.instructions, [90]);
  assert.deepEqual(ev.files.map((f) => f.path), ["b.txt"]);
  // a task notice glued in front of the tag of an instruction: it is that instruction first
  await recordInjection("sess-glued", { id: 97, evidence: "normal" }, project, { env });
  assert.equal(await turnStart("sess-glued", `<task-notification>\n<status>completed</status>\n</task-notification>\n${tag(97)}`, { env }), "started");
  assert.deepEqual((await collectEvidence(stopEvent("sess-glued", project), { env, settingsPath: settings })).instructions, [97]);

  // a turn left open without any Stop (crash, session resumed), then a new remote instruction: the old turn and
  // what happened since are not in the new evidence
  const crashed = "sess-stale";
  await recordInjection(crashed, { id: 91, evidence: "normal" }, project, { env });
  assert.equal(await turnStart(crashed, tag(91), { env }), "started");
  put(project, "other.txt", "edited by hand after the crash\n");
  await recordInjection(crashed, { id: 92, evidence: "normal" }, project, { env });
  assert.equal(await turnStart(crashed, tag(92), { env }), "started");
  put(project, "a.txt", lines(21));
  ev = await collectEvidence(stopEvent(crashed, project), { env, settingsPath: settings });
  assert.deepEqual(ev.instructions, [92]);
  assert.deepEqual(ev.files.map((f) => f.path), ["a.txt"]);
  assert.ok(!JSON.stringify(ev).includes("edited by hand"));

  // the legitimate join: a Stop that waited for a background task was seen
  const paused = "sess-join";
  await recordInjection(paused, { id: 93, evidence: "normal" }, project, { env });
  assert.equal(await turnStart(paused, tag(93), { env }), "started");
  assert.equal(await collectEvidence(stopEvent(paused, project, { background_tasks: [{ status: "running" }] }), { env, settingsPath: settings }), null);
  await recordInjection(paused, { id: 94, evidence: "normal" }, project, { env });
  assert.equal(await turnStart(paused, tag(94), { env }), "joined");
  ev = await collectEvidence(stopEvent(paused, project), { env, settingsPath: settings });
  assert.deepEqual(ev.instructions, [93, 94]);
});

test("technical prompts are recognised in one place: only the start of the prompt counts", () => {
  assert.equal(technicalPrompt('<agent-message from="worker-impl">done</agent-message>'), "agent-message");
  assert.equal(technicalPrompt("\n  <task-notification>\n<task-id>b1</task-id>\n</task-notification>"), "task-notification");
  for (const typed of ["what does <task-notification> mean?", "fix it <agent-message from=\"x\">", tag(12), "<task-notifications>", "", null, undefined, 3, {}]) {
    assert.equal(technicalPrompt(typed), null, String(typed));
  }
});

test("background tasks during a remote turn: the task notice keeps the evidence open until the Stop that closes the turn", async () => {
  const project = repo();
  const sid = "sess-background";
  const env = envFor(project);
  const notice = { session_id: sid, hook_event_name: "UserPromptSubmit", prompt: '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command "npm test" completed (exit code 0)</summary>\n</task-notification>' };
  await recordInjection(sid, { id: 95, evidence: "light" }, project, { env });
  await start(sid, [95], env);
  put(project, "b.txt", "b\nbefore the background task\n");
  // the test run is launched in the background, and the turn stops while it runs: no evidence yet
  assert.deepEqual(await hook("command-log.mjs", [], bash(sid, "npm test", { tool_input: { command: "npm test", run_in_background: true } }), env), SILENT);
  assert.deepEqual(await hook("forward.mjs", ["hook"], stopEvent(sid, project, { last_assistant_message: "waiting", background_tasks: [{ id: "b1", type: "shell", status: "running" }] }), env), SILENT);
  assert.equal(posted(sid).length, 1);
  assert.equal(posted(sid)[0].body.evidence, undefined);
  // the end of the task arrives as a prompt, through the real hooks: the record, the turn and the log stay
  const before = readFileSync(paths(sid, env).record, "utf8");
  assert.deepEqual(await hook("turn-start.mjs", [], notice, env), SILENT);
  assert.deepEqual(await hook("forward.mjs", ["hook"], notice, env), SILENT);
  assert.equal(readFileSync(paths(sid, env).record, "utf8"), before, "the record is untouched");
  assert.ok(existsSync(paths(sid, env).log));
  put(project, "a.txt", lines(22));
  assert.deepEqual(await hook("command-log.mjs", [], bash(sid, "git status"), env), SILENT);
  // the Stop that closes the turn carries the evidence of the whole turn, both halves
  assert.deepEqual(await hook("forward.mjs", ["hook"], stopEvent(sid, project), env), SILENT);
  const ev = posted(sid).at(-1).body.evidence;
  assert.deepEqual(ev.instructions, [95]);
  assert.equal(ev.files_changed, 2);
  assert.equal(ev.commands, 2);
  assert.equal(ev.checks_run, true);
  assert.ok(!existsSync(paths(sid, env).record) && !existsSync(paths(sid, env).log));
});

test("the last command of a turn is in the evidence: the command log hook is synchronous, and a test run logged just before Stop counts", async () => {
  // Claude Code waits for a hook that is not `async` before the model goes on: the line is written before Stop.
  const config = JSON.parse(readFileSync(`${root}hooks/hooks.json`, "utf8")).hooks;
  for (const name of ["PostToolUse", "PostToolUseFailure"]) {
    const logs = config[name].flatMap((g) => g.hooks).filter((h) => h.args?.some((a) => a.endsWith("/command-log.mjs")));
    assert.equal(logs.length, 1, name);
    assert.ok(!("async" in logs[0]) && !("asyncRewake" in logs[0]), `${name}: the command log must not be asynchronous`);
    assert.ok(logs[0].timeout <= 5);
  }
  // The test run is the last thing the turn does; Stop follows at once, with nothing in between.
  const project = repo();
  const sid = "sess-last-command";
  const env = envFor(project);
  await recordInjection(sid, { id: 96, evidence: "light" }, project, { env });
  await start(sid, [96], env);
  assert.deepEqual(await hook("command-log.mjs", [], bash(sid, "ls"), env), SILENT);
  const t0 = Date.now();
  assert.deepEqual(await hook("command-log.mjs", [], bashFailed(sid, "./verify.sh", "Exit code 1\nfailed"), env), SILENT);
  const took = Date.now() - t0;
  assert.deepEqual(await hook("forward.mjs", ["hook"], stopEvent(sid, project, { last_assistant_message: "RAPPORT FINAL : tests run, one failure" }), env), SILENT);
  const ev = posted(sid).at(-1).body.evidence;
  assert.equal(ev.commands, 2);
  assert.equal(ev.commands_failed, 1);
  assert.equal(ev.checks_run, true, "the test run launched just before Stop is seen");
  // Synchronous means it delays every shell command of a remote turn: it must stay far below its 5 s limit.
  assert.ok(took < 2000, `command-log.mjs took ${took} ms`);
  // Outside a remote turn it writes nothing and is just as quick.
  const idle = envFor(project);
  assert.deepEqual(await hook("command-log.mjs", [], bash("sess-no-record", "npm test"), idle), SILENT);
  assert.ok(!existsSync(paths("sess-no-record", idle).log));
});

test("every hook body of this file left with sent_at as its one extra field, a time of this run", () => {
  assert.deepEqual(unstamped, []);
  const hooks = calls.filter((c) => c.path.startsWith("/hook") && c.body);
  assert.ok(hooks.length > 20);
  for (const c of hooks) assert.ok(Number.isInteger(c.sent_at) && c.sent_at <= Date.now() && c.sent_at > Date.now() - 10 * 60 * 1000, `${c.path}: ${c.sent_at}`);
  assert.ok(hooks.some((c) => c.body.evidence), "the body that carries evidence is stamped too");
});
