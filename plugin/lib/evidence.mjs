// Evidence: facts about a turn started by a remote instruction, that the model did not write.
// The relay records a starting point when it injects an instruction, the hooks log the shell commands of the
// turn, and the Stop hook compares two git trees of the working directory. Node built-ins only.
//
// Nothing here ever throws on purpose towards a hook: callers still wrap every call, because a hook must
// never fail a session.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { userSettingsPath } from "./endpoint.mjs";

export { userSettingsPath }; // the one rule for finding the user's settings file lives in ./endpoint.mjs

export const LEVELS = ["light", "normal", "strict"];
export const DIFF_CAPS = { normal: 60_000, strict: 150_000 };
export const COMMAND_CUT = 200;
export const DEFAULT_BUDGET_MS = 3_000;
const STALE_MS = 24 * 60 * 60 * 1000;
const MAX_OUTPUT = 64 * 1024 * 1024;
const ARGS_PER_CALL = 8_000; // characters of paths per git call: under every platform's command line limit

// ---------------------------------------------------------------------------------------------- levels

/** A level name, or "light" for anything unknown, absent or malformed. */
export function normLevel(value) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return LEVELS.includes(v) ? v : "light";
}
const rank = (l) => LEVELS.indexOf(normLevel(l));
export const lowerLevel = (a, b) => LEVELS[Math.min(rank(a), rank(b))];
export const higherLevel = (a, b) => LEVELS[Math.max(rank(a), rank(b))];

/**
 * Entries `<absolute project path>=<level>` of the `evidence_projects` option. The way Claude Code serializes
 * a multiple option is not documented: a JSON array of strings is accepted, and so is one string split on
 * newlines, commas or semicolons. An invalid entry is ignored.
 */
export function parseProjectEntries(raw) {
  let items = [];
  if (Array.isArray(raw)) items = raw;
  else if (typeof raw === "string" && raw.trim()) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {}
    if (Array.isArray(parsed)) items = parsed;
    else items = (typeof parsed === "string" ? parsed : raw).split(/[\n\r,;]+/);
  }
  const entries = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const cut = item.lastIndexOf("=");
    if (cut <= 0) continue;
    const path = item.slice(0, cut).trim();
    const level = item.slice(cut + 1).trim().toLowerCase();
    if (!isAbsolute(path) || !LEVELS.includes(level)) continue;
    entries.push({ path, level });
  }
  return entries;
}

const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** The ceiling one pair of option values gives a project: the general one, or the last entry that names the project. */
function ceilingFrom(general, projects, projectDir) {
  let ceiling = normLevel(general);
  if (!projectDir) return ceiling;
  const here = real(projectDir);
  for (const { path, level } of parseProjectEntries(projects)) {
    if (real(path) === here) ceiling = level;
  }
  return ceiling;
}

/**
 * The ceiling the user's settings file gives a project: `pluginConfigs`, every entry of this plugin that sets
 * an evidence option, the lowest of them. File missing, unreadable, or no such entry: light.
 */
export function settingsCeiling(projectDir, settingsPath = userSettingsPath()) {
  let configs;
  try {
    configs = JSON.parse(readFileSync(settingsPath, "utf8")).pluginConfigs;
  } catch {
    return "light";
  }
  if (!configs || typeof configs !== "object") return "light";
  let ceiling = null;
  for (const [key, entry] of Object.entries(configs)) {
    if (key !== "passe-plat" && !key.startsWith("passe-plat@")) continue;
    const options = entry?.options;
    if (!options || typeof options !== "object") continue;
    if (options.evidence_ceiling === undefined && options.evidence_projects === undefined) continue;
    const mine = ceilingFrom(options.evidence_ceiling, options.evidence_projects, projectDir);
    ceiling = ceiling === null ? mine : lowerLevel(ceiling, mine);
  }
  return ceiling ?? "light";
}

/**
 * The ceiling in force for a project folder: the LOWER of what the plugin options say in the hook's
 * environment and what the user's own settings file says. Both must agree to go above light, so neither an
 * environment variable set by a project nor any file of the project can raise it.
 */
export function ceilingFor(projectDir, env = process.env, settingsPath = userSettingsPath()) {
  const fromEnv = ceilingFrom(env.CLAUDE_PLUGIN_OPTION_EVIDENCE_CEILING, env.CLAUDE_PLUGIN_OPTION_EVIDENCE_PROJECTS, projectDir);
  if (fromEnv === "light") return "light";
  return lowerLevel(fromEnv, settingsCeiling(projectDir, settingsPath));
}

// ------------------------------------------------------------------------------------------- guard rails

const SECRET_NAMES = [
  /\.env$/, /^\.env\./, /^\.envrc$/, /\.(pem|key|p8|p12|pkcs12|pfx|crt|cer|der|jks|keystore|ppk|kdbx|gpg|asc)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/, /\.vars$/, /^\.dev\.vars/, /^vars\.ya?ml$/, /\.tfvars(\.json)?$/, /\.tfstate(\..*)?$/,
  /^\.npmrc$/, /^\.netrc$/, /^\.htpasswd$/, /^\.pgpass$/, /^\.pypirc$/, /^\.git-credentials$/, /^kubeconfig/,
  /^service-account.*\.json$/, /-adminsdk-.*\.json$/,
  /^\.?mcp\.json$/, /^settings\.local\.json$/, /^local\.settings\.json$/,
  // Names that say what they hold, as data files only: auth.ts, tokens.js or password.py are ordinary code.
  /^\.?(auth|tokens?|passwords?|passwd|api[_-]?keys?)(\.(json|ya?ml|toml|txt|ini|conf|cfg|xml|csv|properties|bak|old))?$/,
  /\.(token|keytab|ovpn)$/, /^_netrc$/, /^\.my\.cnf$/, /^\.boto$/, /^\.s3cfg$/, /^\.dockercfg$/, /^\.vault-token$/, /^\.terraformrc$/, /^terraform\.rc$/,
];
const SECRET_PATHS = [
  /secret|credential|production/, // anywhere in the path
  /(^|[._\-/])prod($|[._\-/])/, // "prod" as a word: config/prod.yaml, application-prod.properties, not product.ts
  /(^|\/)(group_vars|host_vars)\//,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)\.(aws|ssh|gnupg|azure)\//, /(^|\/)\.kube\/config$/, /(^|\/)\.config\/(gcloud|gh)\//,
];

/** True when the path looks like a secret or a production configuration: its diff never leaves the machine. */
export function isSecretPath(path) {
  const p = String(path).replace(/\\/g, "/").toLowerCase();
  if (SECRET_PATHS.some((re) => re.test(p))) return true;
  const name = p.split("/").pop() ?? "";
  return SECRET_NAMES.some((re) => re.test(name));
}

/** True when the path looks like a test file. */
export function isTestPath(path) {
  const p = String(path).replace(/\\/g, "/");
  if (/(^|\/)(tests?|__tests__|__mocks__|specs?|e2e|testing|fixtures)\//i.test(p)) return true;
  const name = p.split("/").pop() ?? "";
  return (
    /\.(test|spec|e2e)\.[^.]+$/i.test(name) || /_(test|spec)\.[a-z0-9]+$/i.test(name) || /^test_.+\.py$/i.test(name) ||
    /^conftest\.py$/i.test(name) || /Tests?\.(java|kt|kts|cs|php|scala|swift|groovy)$/.test(name)
  );
}

/**
 * Caps a diff: keeps the beginning and the end, replaces the middle by one line, and says how many
 * characters went away. The result is never longer than `cap`.
 */
export function capDiff(text, cap) {
  if (text.length <= cap) return { text, cut: 0 };
  const side = Math.max(0, Math.floor((cap - 64) / 2));
  const head = text.slice(0, side);
  const tail = side ? text.slice(-side) : "";
  const cut = text.length - head.length - tail.length;
  return { text: `${head}${head.endsWith("\n") || !head ? "" : "\n"}[… ${cut} characters cut …]\n${tail}`, cut };
}

// A command counts as a check when a test or type-check program is what a shell would RUN, not when such a
// name is an argument of another program: "cat verify.sh", "grep -n test run-all.sh" or "git diff -- x.test.mjs"
// run cat, grep and git. So the command line is cut into simple commands, and only the program of each one
// (after "cd x &&", "env A=b", "npx" and the like) and its first arguments are looked at.

/** Simple commands of a shell command line, each as its list of words. Quotes group; operators separate. */
function simpleCommands(command) {
  const list = [];
  let words = [];
  let word = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) list.push(words);
    words = [];
  };
  // A here-document is data, not commands: its lines are skipped.
  const text = String(command ?? "");
  let lineStart = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (c === undefined || c === "\n") {
      endCommand();
      const here = /<<-?\s*(?:"([^"]+)"|'([^']+)'|\\?([\w.-]+))/.exec(text.slice(lineStart, i));
      if (here && c !== undefined) {
        const stop = here[1] ?? here[2] ?? here[3];
        for (;;) {
          const end = text.indexOf("\n", i + 1);
          const line = text.slice(i + 1, end === -1 ? text.length : end);
          i = end === -1 ? text.length : end;
          if (line.trim() === stop || end === -1) break;
        }
      }
      lineStart = i + 1;
    } else if (c === "'" || c === '"') {
      let end = i + 1;
      let quoted = "";
      for (; end < text.length && text[end] !== c; end++) {
        if (c === '"' && text[end] === "\\" && end + 1 < text.length) end++;
        quoted += text[end];
      }
      word = (word ?? "") + quoted;
      i = end;
    } else if (c === "\\" && i + 1 < text.length) word = (word ?? "") + text[++i];
    else if (c === " " || c === "\t" || c === "\r") endWord();
    else if (c === "#" && word === null) {
      const end = text.indexOf("\n", i); // a comment
      i = (end === -1 ? text.length : end) - 1;
    } else if (c === "&" && (text[i - 1] === ">" || text[i + 1] === ">")) word = (word ?? "") + c; // 2>&1, &>
    else if (";&|(){}\u0060".includes(c) || (c === "$" && text[i + 1] === "(")) endCommand();
    else word = (word ?? "") + c;
  }
  return list;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "time", "exec", "command", "nohup", "sudo", "nice", "builtin"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const RUNNERS = new Set(["jest", "vitest", "mocha", "ava", "pytest", "py.test", "tox", "nox", "phpunit", "pest", "rspec", "mypy", "pyright", "tsc", "vue-tsc", "ctest"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const BUILD_TOOLS = new Set(["deno", "dotnet", "mvn", "mvnw", "gradle", "gradlew", "swift", "mix", "zig", "flutter", "dart", "composer", "playwright"]);
/** A package script or a make target that says it tests or type-checks. */
const CHECK_SCRIPT = /^(tests?|t|check|verify|typecheck|type-check|tsc|e2e|spec|types)$|(^|[:_.-])(tests?|typecheck|type-check|tsc)($|[:_.-])/i;
/** A script file that says so by its name: ./verify.sh, worker/test/run-all.sh. */
const CHECK_FILE = /^(verify|check|typecheck|type-check|tests?|run-?all|run-?tests?|all-?tests?)\.(sh|bash|zsh|mjs|cjs|js|py)$/i;
const baseName = (word) => word.split(/[\\/]/).pop() ?? "";
/** Options that take a value as their next word, for the tools whose first plain argument matters here. */
const VALUE_OPTIONS = new Set(["--prefix", "-C", "-w", "--workspace", "--filter", "-F", "--cwd", "--dir", "-f", "--file", "--directory", "-p", "--package", "--project", "--manifest-path", "--config"]);
function plainArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") break;
    if (!args[i].startsWith("-")) out.push(args[i]);
    else if (VALUE_OPTIONS.has(args[i])) i++;
  }
  return out;
}

function runsCheck(words, depth) {
  let w = words;
  // Leading NAME=value, shell keywords, and the wrappers that run the program named after them.
  for (let guard = 0; guard < 20 && w.length; guard++) {
    const head = baseName(w[0]);
    if (ASSIGNMENT.test(w[0]) || KEYWORDS.has(w[0])) w = w.slice(1);
    else if (head === "env") {
      w = w.slice(1);
      while (w.length && (w[0].startsWith("-") || ASSIGNMENT.test(w[0]))) w = w.slice(w[0] === "-u" || w[0] === "--unset" || w[0] === "-C" ? 2 : 1);
    } else if (head === "timeout") {
      w = w.slice(1);
      while (w.length && w[0].startsWith("-")) w = w.slice(w[0] === "-s" || w[0] === "-k" ? 2 : 1);
      w = w.slice(1); // the duration
    } else if (head === "npx" || head === "bunx" || head === "pnpx" || head === "xargs") {
      w = w.slice(1);
      while (w.length && w[0].startsWith("-")) w = w.slice(VALUE_OPTIONS.has(w[0]) || (head === "xargs" && /^-[InPLd]$/.test(w[0])) ? 2 : 1);
    } else if ((PACKAGE_MANAGERS.has(head) || head === "bundle") && (w[1] === "exec" || w[1] === "dlx" || w[1] === "x")) {
      w = w.slice(2);
      while (w.length && w[0].startsWith("-")) w = w.slice(1);
    } else if (["poetry", "uv", "pipenv", "pdm", "hatch"].includes(head) && w[1] === "run") w = w.slice(2);
    else break;
  }
  if (!w.length) return false;
  const program = baseName(w[0]);
  const args = w.slice(1);
  const plain = plainArgs(args);
  if (RUNNERS.has(program) || CHECK_FILE.test(program)) return true;
  if (SHELLS.has(program)) {
    const inline = args.indexOf("-c");
    if (inline !== -1) return depth < 3 && typeof args[inline + 1] === "string" && isCheckCommand(args[inline + 1], depth + 1);
    return plain.length > 0 && CHECK_FILE.test(baseName(plain[0]));
  }
  if (program === "node" || program === "nodejs") return args.some((a) => a === "--test" || a.startsWith("--test=")) || (plain.length > 0 && CHECK_FILE.test(baseName(plain[0])));
  if (PACKAGE_MANAGERS.has(program)) {
    if (plain[0] === "run" || plain[0] === "run-script") return plain.length > 1 && CHECK_SCRIPT.test(plain[1]);
    if (plain[0] === "test" || plain[0] === "t") return true;
    // "pnpm typecheck", "yarn test:unit": these three run a script without "run"; npm does not.
    return program !== "npm" && plain.length > 0 && CHECK_SCRIPT.test(plain[0]);
  }
  if (/^python[0-9.]*$/.test(program) || program === "py") {
    const m = args.indexOf("-m");
    return m !== -1 && /^(unittest|pytest|mypy|pyright|tox|nox)$/.test(args[m + 1] ?? "");
  }
  if (program === "go") return plain[0] === "test" || plain[0] === "vet";
  if (program === "cargo") return ["test", "check", "clippy", "nextest"].includes(plain.find((a) => !a.startsWith("+")) ?? "");
  if (program === "make" || program === "just" || program === "rake") return plain.some((target) => CHECK_SCRIPT.test(target));
  if (BUILD_TOOLS.has(program)) return plain[0] === "test" || plain[0] === "check";
  return false;
}

/** True when a shell command runs a test program or a type checker. */
export function isCheckCommand(command, depth = 0) {
  try {
    return simpleCommands(command).some((words) => runsCheck(words, depth));
  } catch {
    return false;
  }
}

// What follows these is a value that must not leave the machine: it is replaced by MASK, the name stays.
// One pass over the command, character by character (no expression that could go back over a long text):
// this runs in the synchronous command-log hook, and a command can be very long.
export const MASK = "***";
const SENSITIVE_NAME = /KEY|TOKEN|SECRET|PASS/i;
const SENSITIVE_OPTION = new Set(["password", "passwd", "passphrase", "pass", "token", "secret", "credential", "credentials", "apikey"]);
const ASSIGN_AT = /[A-Za-z_][A-Za-z0-9_]*=/y;
const OPTION_AT = /--[A-Za-z0-9][A-Za-z0-9_-]*/y;
const BEARER_AT = /Bearer[ \t]+/iy;
const SCHEME_AT = /(?:Basic|Token|Digest)[ \t]+/iy;
const TOKEN_RUN = /[A-Za-z0-9._~+\/=-]+/y;
const HEADER_RUN = /[^\s"'\u0060\\]+/y;
const AUTH_HEADER = /authorization[ \t]*[:=][ \t]*$/i;
const WORD_START = " \t\n\r;&|(\"'\u0060";
const VALUE_STOP = "-<>|&;";
const at = (re, text, i) => ((re.lastIndex = i), re.exec(text));

/**
 * Where the shell word that starts at `start` ends: quotes, $(…), $((…)), ${…} and back quotes are part of
 * the word, up to their matching end. `stop` is the quote the word itself stands in, if any.
 */
function wordEnd(c, start, stop) {
  let j = start;
  const skipTo = (close) => {
    for (j++; j < c.length && c[j] !== close; j++) if (c[j] === "\\" && close !== "'") j++;
  };
  for (; j < c.length; j++) {
    const ch = c[j];
    if (ch === stop) break;
    if (ch === "\\") j++;
    else if (ch === "'" && stop !== '"') skipTo("'");
    else if (ch === '"' || ch === "\u0060") skipTo(ch);
    else if (ch === "$" && c[j + 1] === "{") skipTo("}");
    else if (ch === "$" && c[j + 1] === "(") {
      let depth = 0;
      for (j++; j < c.length; j++) {
        if (c[j] === "(") depth++;
        else if (c[j] === ")" && --depth === 0) break;
        else if (c[j] === "\\") j++;
        else if (c[j] === "'" || c[j] === '"') skipTo(c[j]);
      }
    } else if (" \t\n\r;&|<>()".includes(ch)) break;
  }
  return Math.min(j, c.length);
}

function maskScan(c) {
  let out = "";
  let quote = ""; // the quote the scan stands in: ' or " or none
  let i = 0;
  while (i < c.length) {
    const ch = c[i];
    if (i === 0 || WORD_START.includes(c[i - 1])) {
      let m;
      // NAME=value when NAME contains KEY, TOKEN, SECRET or PASS: the whole shell word of the value
      if ((m = at(ASSIGN_AT, c, i))) {
        const from = i + m[0].length;
        const end = SENSITIVE_NAME.test(m[0]) ? wordEnd(c, from, quote) : from;
        out += end > from ? m[0] + MASK : m[0];
        i = end;
        continue;
      }
      // --password value, --token=value, --api-key value: the last part of the option's name decides
      if (ch === "-" && (m = at(OPTION_AT, c, i))) {
        const parts = m[0].toLowerCase().split(/[-_]/).filter(Boolean);
        const last = parts.at(-1);
        const sensitive = SENSITIVE_OPTION.has(last) || (last === "key" && parts.at(-2) === "api");
        out += m[0];
        i += m[0].length;
        if (!sensitive) continue;
        let from = i;
        if (c[from] === "=") from++;
        else if (c[from] === " " || c[from] === "\t") while (c[from] === " " || c[from] === "\t") from++;
        else continue;
        if (from >= c.length || VALUE_STOP.includes(c[from]) || c[from] === "\n" || c[from] === quote) continue;
        const end = wordEnd(c, from, quote);
        if (end > from) {
          out += c.slice(i, from) + MASK;
          i = end;
        }
        continue;
      }
      // Bearer xxx: in an Authorization header, or followed by something that looks like a token
      const header = AUTH_HEADER.test(c.slice(Math.max(0, i - 40), i));
      if ((ch === "B" || ch === "b") && (m = at(BEARER_AT, c, i))) {
        const from = i + m[0].length;
        const run = at(header ? HEADER_RUN : TOKEN_RUN, c, from);
        out += m[0];
        i = from;
        if (run && (header || run[0].length >= 16)) {
          out += MASK;
          i = from + run[0].length;
        }
        continue;
      }
      // Authorization: Basic xxx, and the other schemes of that header
      if (header && (m = at(SCHEME_AT, c, i))) {
        const from = i + m[0].length;
        const run = at(HEADER_RUN, c, from);
        out += m[0] + (run ? MASK : "");
        i = from + (run ? run[0].length : 0);
        continue;
      }
    }
    // scheme://user:password@host
    if (ch === ":" && c[i + 1] === "/" && c[i + 2] === "/" && /[A-Za-z0-9]/.test(c[i - 1] ?? "")) {
      let colon = -1;
      let j = i + 3;
      for (const limit = Math.min(c.length, j + 300); j < limit && !" \t\n\r/@\"'".includes(c[j]); j++) if (c[j] === ":" && colon === -1) colon = j;
      if (c[j] === "@" && colon !== -1 && j > colon + 1) {
        out += c.slice(i, colon + 1) + MASK;
        i = j;
        continue;
      }
    }
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < c.length) {
        out += ch + c[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
    out += ch;
    i++;
  }
  return out;
}

/** A shell command with the values that look like credentials replaced by a fixed marker. */
export function maskCommand(command) {
  const c = String(command ?? "");
  try {
    return maskScan(c);
  } catch {
    return c;
  }
}

/** Splits a unified diff into one piece per file ("diff --git" headers); what stands before the first one is a piece too. */
const fileChunks = (text) => text.split(/^(?=diff --git )/m).filter(Boolean);
const CHUNK_FLOOR = 600; // the least a file keeps of its diff: its header and a few lines on each side

/** The largest length L, CHUNK_FLOOR at least, such that cutting every piece to L fits the budget; null when none does. */
function fillLevel(lengths, budget) {
  const total = (limit) => lengths.reduce((n, len) => n + Math.min(len, limit), 0);
  if (total(CHUNK_FLOOR) > budget) return null;
  let low = CHUNK_FLOOR;
  let high = Math.max(CHUNK_FLOOR, ...lengths);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (total(mid) <= budget) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * Caps a diff of several files without losing a whole file in the cut: each file is cut on its own, in its
 * own middle, and the longest ones first, so that a short file stays whole. Test files give way first: the
 * others are only cut when cutting the tests down to a few lines each is not enough.
 * Same result shape as capDiff: `cut` is the total of what went away, and the text is never longer than `cap`.
 */
export function capDiffByFile(text, cap) {
  if (text.length <= cap) return { text, cut: 0 };
  const chunks = fileChunks(text);
  if (chunks.length < 2) return capDiff(text, cap);
  const header = (chunk) => chunk.slice(0, chunk.indexOf("\n") === -1 ? chunk.length : chunk.indexOf("\n")).replace(/"$/, "");
  const isTest = chunks.map((chunk) => chunk.startsWith("diff --git ") && isTestPath(header(chunk)));
  const sizes = chunks.map((chunk) => chunk.length);
  const limits = sizes.map(() => Infinity);
  const sum = (keep) => sizes.reduce((n, len, i) => n + (keep(i) ? Math.min(len, limits[i]) : 0), 0);
  // 1. the tests alone give way
  let level = fillLevel(sizes.filter((_, i) => isTest[i]), cap - sum((i) => !isTest[i]));
  if (level !== null && isTest.some(Boolean)) isTest.forEach((t, i) => t && (limits[i] = level));
  else {
    // 2. the tests keep a few lines each, and the others share what is left
    isTest.forEach((t, i) => t && (limits[i] = CHUNK_FLOOR));
    level = fillLevel(sizes.filter((_, i) => !isTest[i]), cap - sum((i) => isTest[i]));
    if (level === null) return capDiff(text, cap); // too many files for each to keep something: one cut in the middle
    isTest.forEach((t, i) => !t && (limits[i] = level));
  }
  let cut = 0;
  const out = chunks.map((chunk, i) => {
    if (chunk.length <= limits[i]) return chunk;
    const capped = capDiff(chunk, limits[i]);
    cut += capped.cut;
    return capped.text;
  });
  return { text: out.join(""), cut };
}

// ------------------------------------------------------------------------------------------ hook events

// A channel tag is short. The bound keeps the search linear on a text made of unclosed "<channel " (an
// unbounded [^>]* would start over from each of them), and a longer "tag" is not one the channel wrote.
const TAG_MAX = 300;
const CHANNEL_TAG = new RegExp(`<channel\\b[^>]{0,${TAG_MAX}}>`, "g");
const LEADING_TAG = new RegExp(`^\\s*<channel\\b[^>]{0,${TAG_MAX}}>`);
/** The most channel tags of one prompt that leave whole, outside the 500 characters. */
export const TAGS_KEPT = 20;

/** Instruction numbers carried by the passe-plat channel tags of a prompt. */
export function instructionTags(prompt) {
  const ids = [];
  for (const [tag] of String(prompt ?? "").matchAll(CHANNEL_TAG)) {
    const source = /\bsource\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
    const id = /\binstruction\s*=\s*(?:"(\d+)"|'(\d+)')/.exec(tag);
    if (source && id && (source[1] ?? source[2]).includes("passe-plat")) ids.push(id[1] ?? id[2]);
  }
  return [...new Set(ids)];
}

/** Instruction numbers of a prompt that starts with a passe-plat channel tag: what the channel itself injects. */
export function leadingTags(prompt) {
  const m = LEADING_TAG.exec(String(prompt ?? ""));
  return m ? instructionTags(m[0]) : [];
}

export const BYPASS = "bypassPermissions";
/** What the user reads in the terminal when a remote instruction is refused there: one fixed sentence. */
export const BYPASS_BLOCK_REASON = "passe-plat refuses a remote instruction while the session is in bypassPermissions: nothing was run.";

/**
 * True when a UserPromptSubmit event is a remote instruction submitted to a session in bypassPermissions: the
 * session was switched to that mode while idle, so neither the relay nor the Worker knew, and the instruction
 * was delivered. Only a prompt that STARTS with a passe-plat channel tag counts: what the channel injects.
 * A prompt the user typed that quotes a tag further on is the user's own.
 */
export function remotePromptInBypass(event) {
  return event?.permission_mode === BYPASS && leadingTags(event.prompt).length > 0;
}

export const PROMPT_CUT = 500;
/**
 * The prompt as it leaves the machine: its first 500 characters, and every passe-plat channel tag of an
 * instruction in full, wherever it stands (the tags do not count in the 500; 20 of them at most, 300
 * characters each at most, so what leaves is bounded whatever the prompt). The Worker reads the tags to
 * know which instruction a prompt starts, and when one prompt carries two instructions the second tag stands
 * after the whole text of the first: keeping only the leading one would lose it.
 */
export function trimPrompt(prompt) {
  if (typeof prompt !== "string") return prompt;
  let out = "";
  let room = PROMPT_CUT;
  let at = 0;
  /** Copies the text from `at` to `to` while there is room; true when some of it was left out. */
  const text = (to) => {
    const piece = prompt.slice(at, Math.min(to, at + room));
    out += piece;
    room -= piece.length;
    return piece.length < to - at;
  };
  let kept = 0;
  for (const m of prompt.matchAll(CHANNEL_TAG)) {
    if (!instructionTags(m[0]).length) continue;
    if (++kept > TAGS_KEPT) break; // the tags beyond these count as text

    // Where text was left out before a tag, one line break stands for it: the tag never sticks to cut text.
    if (text(m.index) && !out.endsWith("\n")) out += "\n";
    out += m[0];
    at = m.index + m[0].length;
  }
  text(prompt.length);
  return out;
}

/** What the evidence says when a remote turn has no starting point: a fixed sentence, shown as it is. */
export const NO_START_NOTE =
  "no starting point is recorded for this turn: the relay wrote none, or it was deleted since (an interrupted turn, 24 hours); if every turn says so, restart the session";

/**
 * Technical prompts: Claude Code submits them to the session as a prompt (UserPromptSubmit fires), but nobody
 * typed them. This is the one place of the plugin that recognises them; the Worker keeps the same list in
 * src/hooks.ts (`technicalPrompt`). Forms observed in the `prompt` field of the hook:
 *  - <agent-message from="…">: a sub-agent's return;
 *  - <task-notification>: the end of a background task.
 * The hooks documentation describes neither these forms nor an origin field: the list comes from observation.
 * Only the start of the prompt counts: typed text that quotes one of these tags further on is a typed prompt.
 * Returns "agent-message", "task-notification", or null for any other prompt.
 */
export function technicalPrompt(prompt) {
  const m = typeof prompt === "string" ? /^\s*<(agent-message|task-notification)\b/.exec(prompt) : null;
  return m ? m[1] : null;
}

const FINISHED = new Set([
  "completed", "complete", "done", "finished", "succeeded", "success", "failed", "error", "errored", "killed",
  "cancelled", "canceled", "stopped", "exited", "terminated", "timed_out", "timeout",
]);

/** False when the Stop event still has a background task running: the turn is not over. */
export function tasksFinished(event) {
  const tasks = event?.background_tasks;
  if (!Array.isArray(tasks)) return true;
  return tasks.every((t) => t && typeof t.status === "string" && FINISHED.has(t.status.trim().toLowerCase()));
}

/** One line of the command log, from a PostToolUse or PostToolUseFailure event of the Bash tool. */
export function commandEntry(event, now = Date.now()) {
  // Masked before it is written: a credential typed in a command is not kept in the local log either.
  const entry = { t: now, command: maskCommand(event?.tool_input?.command) };
  if (event?.hook_event_name === "PostToolUseFailure") {
    entry.failed = true;
    const code = /^\s*Exit code (-?\d+)/.exec(String(event.error ?? "").split("\n")[0]);
    if (code) entry.exit = Number(code[1]);
    else {
      entry.exit = null;
      if (event.is_interrupt) entry.interrupted = true;
    }
  } else if (event?.tool_input?.run_in_background) entry.exit = null; // launched, not finished: no exit code yet
  else entry.exit = 0;
  return entry;
}

// ---------------------------------------------------------------------------------------- local storage

/** A data folder name that can be used: absolute, and not an unresolved "${CLAUDE_PLUGIN_DATA}" placeholder. */
const usable = (d) => typeof d === "string" && d !== "" && !d.includes("${") && isAbsolute(d);
const ownDataDir = (env) => (usable(env.CLAUDE_PLUGIN_DATA) ? env.CLAUDE_PLUGIN_DATA : null);

/**
 * The folder every process of the plugin can name without being told: under the home folder, the same for
 * the relay and for the hooks. The home folder is read as os.homedir() reads it, from the given environment.
 */
export function sharedDataDir(env = process.env) {
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  return join(home, ".claude", "plugins", "data", "passe-plat-local");
}

/** The plugin's data folder: never the project folder. CLAUDE_PLUGIN_DATA when it is usable, else the shared folder. */
export function dataDir(env = process.env) {
  return ownDataDir(env) ?? sharedDataDir(env);
}

const readPointer = (file) => {
  try {
    const there = readFileSync(file, "utf8").trim();
    return usable(there) ? there : null;
  } catch {
    return null;
  }
};

/**
 * Where the record and the command log of a session live. The relay and the hooks are separate processes and
 * Claude Code does not promise them the same CLAUDE_PLUGIN_DATA (one of them may get none, or an unresolved
 * placeholder), so both find the place by this one rule and never each by its own variable:
 *  - the folder of its own variable, when it is usable and the record is there;
 *  - else the shared folder, when the record is there (the other side had no usable variable);
 *  - else the folder a pointer in the shared folder names, when the record is there (the other side wrote in
 *    the folder of its own variable, and this side has none or another one);
 *  - else, for a record that does not exist yet: its own folder when it has one, the shared folder otherwise.
 * `pointer` is the file to leave in the shared folder when the record is written elsewhere, null otherwise.
 */
export function paths(sessionId, env = process.env) {
  const key = createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 32);
  const at = (base) => {
    const dir = join(base, "evidence");
    return { dir, record: join(dir, `${key}.json`), log: join(dir, `${key}.log`) };
  };
  const own = ownDataDir(env);
  const shared = sharedDataDir(env);
  const pointer = join(shared, "evidence", `${key}.at`);
  const has = (base) => Boolean(base) && existsSync(at(base).record);
  let base = own ?? shared;
  if (!has(own)) {
    const there = has(shared) ? shared : readPointer(pointer);
    if (has(there)) base = there;
  }
  return { ...at(base), pointer: base !== shared ? pointer : null };
}

function writeRecord(p, record) {
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  const tmp = `${p.record}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...record, updated_at: Date.now() }), { mode: 0o600 });
  renameSync(tmp, p.record);
  if (!p.pointer) return;
  // A process without a usable CLAUDE_PLUGIN_DATA finds the record through this. Never worth failing for.
  // Written again with every write of the record: the pointer is then never older than the record, and the
  // sweep of files older than 24 hours cannot take it away from a record that is still alive.
  try {
    const there = join(p.dir, "..");
    mkdirSync(join(p.pointer, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(p.pointer, there, { mode: 0o600 });
  } catch {}
}

const remove = (file) => {
  try {
    rmSync(file, { force: true });
  } catch {}
};

/** Deletes the record and the command log of a session. */
export function dropRecord(sessionId, env = process.env) {
  const p = paths(sessionId, env);
  remove(p.record);
  remove(p.log);
  if (p.pointer) remove(p.pointer);
}

/** The record of a session, or null. A record older than 24 h is stale: it is deleted. */
export function loadRecord(sessionId, env = process.env, now = Date.now()) {
  const p = paths(sessionId, env);
  let record;
  try {
    record = JSON.parse(readFileSync(p.record, "utf8"));
  } catch {
    return null;
  }
  const fresh = record && record.v === 1 && Number.isFinite(record.updated_at) && now - record.updated_at <= STALE_MS;
  if (!fresh) {
    dropRecord(sessionId, env);
    return null;
  }
  if (!Array.isArray(record.queued)) record.queued = [];
  return record;
}

/**
 * Forgets instructions that will never start a turn (their prompt was blocked): they leave the queue, and the
 * record goes away with the last of them when no turn is open.
 */
export function dropQueued(sessionId, ids, env = process.env) {
  const p = paths(sessionId, env);
  if (!existsSync(p.record)) return;
  const record = loadRecord(sessionId, env);
  if (!record) return;
  const gone = new Set(ids.map(String));
  const queued = record.queued.filter((q) => !gone.has(String(q.id)));
  if (queued.length === record.queued.length) return;
  record.queued = queued;
  if (queued.length || record.turn) return writeRecord(p, record);
  remove(p.record);
  remove(p.log);
  if (p.pointer) remove(p.pointer);
}

/** Deletes what sessions that never came back left behind. */
function sweep(env, now = Date.now()) {
  for (const dir of new Set([join(dataDir(env), "evidence"), join(sharedDataDir(env), "evidence")])) {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {}
    for (const name of names) {
      try {
        if (now - statSync(join(dir, name)).mtimeMs > STALE_MS) remove(join(dir, name));
      } catch {}
    }
  }
}

/** Appends one shell command to the session's log, only when a record exists for that session. */
export function logCommand(event, env = process.env) {
  if (event?.tool_name !== "Bash" || typeof event.session_id !== "string") return false;
  const p = paths(event.session_id, env);
  if (!existsSync(p.record)) return false;
  appendFileSync(p.log, JSON.stringify(commandEntry(event)) + "\n", { mode: 0o600 });
  return true;
}

function readCommands(sessionId, since, env) {
  let raw = "";
  try {
    raw = readFileSync(paths(sessionId, env).log, "utf8");
  } catch {}
  const list = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e.command === "string" && Number.isFinite(e.t) && e.t >= since) list.push(e);
    } catch {} // a torn line: skipped
  }
  return list;
}

// -------------------------------------------------------------------------------------------------- git

class OutOfTime extends Error {}

/** Config that keeps the output standard whatever the user's git configuration says. */
const GIT_CONFIG = [
  "-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", "-c", "core.safecrlf=false", "-c", "core.quotePath=true",
  "-c", "color.ui=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "advice.addEmbeddedRepo=false",
];

function git(args, { dir, env, signal, index }) {
  if (signal?.aborted) return Promise.reject(new OutOfTime("out of time"));
  const childEnv = { ...env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  delete childEnv.GIT_INDEX_FILE;
  if (index) childEnv.GIT_INDEX_FILE = index;
  return new Promise((done, fail) => {
    execFile("git", [...GIT_CONFIG, ...args], { cwd: dir, env: childEnv, signal, maxBuffer: MAX_OUTPUT, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return done(stdout);
      if (signal?.aborted || err.name === "AbortError" || err.code === "ABORT_ERR") return fail(new OutOfTime("out of time"));
      err.stderr = String(stderr ?? "");
      fail(err);
    });
  });
}

/**
 * The state of a working directory: current commit, branch, and the git tree of everything in it (tracked
 * and untracked, git-ignored files left out). The tree is built in a temporary index, seeded from a copy of
 * the real one so that only changed files are hashed. The real index and the working tree are never touched;
 * the only trace is unreferenced objects in the repository's object store.
 * Returns { git: "ok", head, branch, tree, top } (top: the repository's top level) or { git: "no-git" | "not-a-repo" | "error", note, timedOut? }.
 * The note is a fixed sentence: never a path, never git's own output.
 */
export async function snapshot(dir, { signal, env = process.env } = {}) {
  if (!dir || !existsSync(dir)) return { git: "error", note: "directory not found" };
  const ctx = { dir, env, signal };
  let tmp;
  try {
    let info;
    try {
      info = (await git(["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-path", "index"], ctx)).split("\n");
    } catch (err) {
      if (err instanceof OutOfTime) throw err;
      if (err.code === "ENOENT") return { git: "no-git", note: "git is not installed" };
      if (/not a git repository/i.test(err.stderr)) return { git: "not-a-repo", note: "not a git repository" };
      if (/dubious ownership/i.test(err.stderr)) return { git: "error", note: "git does not trust this repository" };
      return { git: "error", note: "git could not read the repository" };
    }
    if (info[0].trim() !== "true" || !info[1]) return { git: "error", note: "not inside a work tree" };
    // The project folder may sit below the top level: the tree is the whole repository's, seen from its top.
    const top = info[1].replace(/\r$/, "");

    tmp = mkdtempSync(join(tmpdir(), "passe-plat-index-"));
    const index = join(tmp, "index");
    let seeded = false;
    try {
      copyFileSync(resolve(dir, info[2].replace(/\r$/, "")), index);
      seeded = true;
    } catch {} // no index yet (empty repository): git creates one
    const withIndex = { ...ctx, dir: top, index };
    try {
      await git(["add", "-A"], withIndex);
    } catch (err) {
      if (err instanceof OutOfTime) throw err;
      // A copied index git cannot use, or one unreadable file: start from nothing and skip what cannot be read.
      if (seeded) remove(index);
      remove(`${index}.lock`);
      await git(["add", "-A", "--ignore-errors"], withIndex).catch((e) => {
        if (e instanceof OutOfTime) throw e;
      });
    }
    let tree;
    try {
      tree = (await git(["write-tree"], withIndex)).trim();
    } catch (err) {
      if (err instanceof OutOfTime) throw err;
      return { git: "error", note: "git could not snapshot the working directory" };
    }
    const quiet = (p) => p.catch((e) => (e instanceof OutOfTime ? Promise.reject(e) : ""));
    const [head, branch] = await Promise.all([
      quiet(git(["rev-parse", "--verify", "-q", "HEAD^{commit}"], ctx)),
      quiet(git(["symbolic-ref", "--short", "-q", "HEAD"], ctx)),
    ]);
    return { git: "ok", head: head.trim() || null, branch: branch.trim() || "HEAD", tree, top };
  } catch (err) {
    if (err instanceof OutOfTime) return { git: "error", note: "timed out", timedOut: true };
    return { git: "error", note: "git failed" };
  } finally {
    if (tmp) {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {}
    }
  }
}

/** A snapshot with its own deadline, for the callers that are not the Stop hook. */
async function snapshotWithin(dir, ms, env) {
  const control = new AbortController();
  const timer = ms > 0 ? setTimeout(() => control.abort(), ms) : (control.abort(), null);
  try {
    return await snapshot(dir, { signal: control.signal, env });
  } finally {
    clearTimeout(timer);
  }
}

const DIFF_OPTIONS = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--submodule=short"];

/** Every file that differs between two trees: { path, added, deleted } or { path, binary: true }. */
async function changedFiles(before, after, ctx) {
  const out = await git(["diff", "--numstat", "-z", ...DIFF_OPTIONS, before, after], ctx);
  const files = [];
  for (const entry of out.split("\0")) {
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(entry);
    if (!m) continue;
    files.push(m[1] === "-" ? { path: m[3], binary: true } : { path: m[3], added: Number(m[1]), deleted: Number(m[2]) });
  }
  return files;
}

/** The unified diff of the given paths only, asked for by name: nothing else is ever read. */
async function diffOf(pathList, before, after, ctx) {
  let text = "";
  for (let i = 0; i < pathList.length; ) {
    const batch = [];
    for (let size = 0; i < pathList.length && (!batch.length || size + pathList[i].length < ARGS_PER_CALL); i++) {
      batch.push(pathList[i]);
      size += pathList[i].length + 1;
    }
    text += await git(
      ["--literal-pathspecs", "diff", ...DIFF_OPTIONS, "--unified=3", "--src-prefix=a/", "--dst-prefix=b/", before, after, "--", ...batch],
      ctx,
    );
  }
  return text;
}

// ---------------------------------------------------------------------------------------- the three steps

/**
 * Step 1, in the relay, before the channel notification: remember the instruction and where the working
 * directory stood. Several instructions injected before a turn starts share one record: union of the
 * numbers, first starting point kept.
 */
export async function recordInjection(sessionId, instruction, dir, { env = process.env, timeoutMs = DEFAULT_BUDGET_MS } = {}) {
  if (!sessionId || instruction?.id === undefined || instruction?.id === null) return null;
  sweep(env);
  const p = paths(sessionId, env);
  const fresh = () => loadRecord(sessionId, env) ?? { v: 1, queued: [] };
  const queue = (record) => {
    const id = String(instruction.id);
    const known = record.queued.some((q) => String(q.id) === id) || record.turn?.instructions?.some((n) => String(n) === id);
    if (!known) record.queued.push({ id: instruction.id, requested: normLevel(instruction.evidence), at: Date.now() });
    record.dir ??= dir;
    return record;
  };
  let record = queue(fresh());
  if (record.baseline && record.dir === dir) return writeRecord(p, record), record;
  writeRecord(p, record); // the record exists from now on, so the commands are logged even if git is slow
  const baseline = await snapshotWithin(dir, timeoutMs, env);
  record = queue(fresh()); // a hook may have written in the meantime
  if (!record.baseline || record.dir !== dir) {
    record.baseline = { ...baseline, at: Date.now() };
    record.dir = dir;
  }
  writeRecord(p, record);
  return record;
}

/** The time the collection may take: 3 seconds, which PASSE_PLAT_EVIDENCE_BUDGET_MS can only lower. */
export function budgetFrom(env = process.env) {
  const raw = env.PASSE_PLAT_EVIDENCE_BUDGET_MS;
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(n) && n >= 0 ? Math.min(n, DEFAULT_BUDGET_MS) : DEFAULT_BUDGET_MS;
}

const sameId = (a) => (b) => String(a) === String(b);

/**
 * Step 2, in the synchronous UserPromptSubmit hook, so that it is over before the model acts.
 *  - The prompt carries the channel tag of a recorded instruction: the turn starts now. The starting point is
 *    taken again, because the instruction may have waited behind a running turn; when that does not finish
 *    in its budget, the injection-time one is kept and the evidence will say so (`baseline: "injection"`).
 *  - Any other prompt, while a turn is recorded as started: that turn is over as far as evidence goes (the
 *    user typed something, or the session was resumed after a crash). Its state and the log are deleted, so
 *    no evidence ever covers a turn the user started. Instructions that have not started stay recorded.
 *  - The prompt starts with the channel tag of an instruction nothing is recorded for (the relay wrote
 *    nothing, or the record was deleted since, by an interrupted turn for instance): the turn is marked as started without a starting point, so
 *    that its Stop says so instead of sending nothing. A typed prompt that only quotes a tag further on is
 *    not concerned.
 * Returns "none", "started", "joined", "ended" or "unrecorded".
 */
export async function turnStart(sessionId, prompt, { env = process.env, budgetMs = budgetFrom(env), now = Date.now() } = {}) {
  if (typeof sessionId !== "string" || !sessionId) return "none";
  const p = paths(sessionId, env);
  const record = existsSync(p.record) ? loadRecord(sessionId, env) : null;
  // The channel injected an instruction the relay recorded nothing for.
  const unrecorded = (known) => {
    const lead = leadingTags(prompt).filter((id) => !known?.turn?.instructions?.some(sameId(id)));
    if (!lead.length) return false;
    const fresh = loadRecord(sessionId, env) ?? { v: 1, queued: [] };
    remove(p.log);
    fresh.turn = { instructions: lead, requested: "light", requested_by: Object.fromEntries(lead.map((id) => [id, "light"])), started_at: now, unrecorded: true };
    fresh.dir ??= env.CLAUDE_PROJECT_DIR || process.cwd();
    writeRecord(paths(sessionId, env), fresh);
    return true;
  };
  if (!record) return unrecorded(null) ? "unrecorded" : "none";
  // A sub-agent's return or a background-task notice arrives as a prompt in the middle of a turn: nobody typed
  // it, so the turn and its evidence stay open until the Stop that really closes it.
  // Only the start of the prompt decides: a sub-agent's return that quotes the tag of an instruction is still
  // technical. One exception, decided by the record and not by the text: a prompt that carries the tag of an
  // instruction really queued for this session starts that instruction, whatever stands before it.
  const ids = instructionTags(prompt);
  const queuedHere = (r) => r.queued.filter((q) => ids.some(sameId(q.id)));
  if (technicalPrompt(prompt) && !queuedHere(record).length) return "none";
  if (!queuedHere(record).length) {
    if (unrecorded(record)) return "unrecorded";
    if (!record.turn || ids.some((id) => record.turn.instructions.some(sameId(id)))) return "none";
    remove(p.log);
    const fresh = loadRecord(sessionId, env);
    if (!fresh) return "ended";
    delete fresh.turn;
    if (fresh.queued.length) writeRecord(p, fresh);
    else remove(p.record);
    return "ended";
  }
  const joinTurn = (turn, mine) => {
    turn.instructions = [...new Set([...turn.instructions, ...mine.map((q) => q.id)])];
    turn.requested_by = { ...turn.requested_by, ...Object.fromEntries(mine.map((q) => [String(q.id), normLevel(q.requested)])) };
    turn.requested = Object.values(turn.requested_by).reduce(higherLevel, normLevel(turn.requested));
    return turn;
  };
  // A turn is open and its Stop waited for a background task: the instruction joins it, same starting point.
  // A turn left open with no Stop at all is stale (the session crashed and was resumed): it is dropped, and
  // this instruction starts its own turn from a fresh starting point.
  const joins = (r) => Boolean(r.turn?.paused_at);
  const refreshed = joins(record) ? null : await snapshotWithin(record.dir, budgetMs, env);
  const fresh = loadRecord(sessionId, env); // the relay may have recorded another instruction meanwhile
  if (!fresh) return "none";
  const mine = queuedHere(fresh);
  if (!mine.length) return "none";
  fresh.queued = fresh.queued.filter((q) => !mine.includes(q));
  if (fresh.turn && !joins(fresh)) {
    delete fresh.turn;
    remove(p.log);
  }
  if (fresh.turn) {
    joinTurn(fresh.turn, mine);
    writeRecord(p, fresh);
    return "joined";
  }
  const turn = joinTurn({ instructions: [], requested: "light", requested_by: {}, started_at: now }, mine);
  if (refreshed?.git !== "ok" && fresh.baseline?.git === "ok") {
    turn.baseline = fresh.baseline;
    turn.baseline_from = "injection";
  } else turn.baseline = { ...(refreshed ?? fresh.baseline), at: Date.now() };
  fresh.turn = turn;
  delete fresh.baseline;
  writeRecord(p, fresh);
  return "started";
}

/**
 * Step 3, in the Stop hook. Returns the evidence object when this Stop closes a turn started by a remote
 * instruction, null otherwise (no record, turn not started, or a background task still running: the record
 * is then kept for the next Stop). Once the evidence is built, the turn and the log are deleted.
 */
export async function collectEvidence(event, options = {}) {
  const kept = await collectKept(event, options);
  kept?.done();
  return kept?.evidence ?? null;
}

/**
 * The same collection, for a caller that sends the evidence and may have to send it again: the turn and the
 * log stay on the disk until the caller calls `done()` (the Worker answered, or the caller gave up).
 * Returns { evidence, done } or null. `done` never throws and deletes once.
 */
export async function collectKept(event, { env = process.env, budgetMs = budgetFrom(env), now = Date.now(), settingsPath = userSettingsPath() } = {}) {
  const sessionId = event?.session_id;
  if (typeof sessionId !== "string" || !sessionId) return null;
  const record = loadRecord(sessionId, env, now);
  if (!record?.turn) return null;
  if (!tasksFinished(event)) {
    // This Stop waits for a background task: the turn stays open, and the record says a Stop was seen.
    if (!record.turn.paused_at) {
      const fresh = loadRecord(sessionId, env, now);
      if (fresh?.turn) {
        fresh.turn.paused_at = now;
        writeRecord(paths(sessionId, env), fresh);
      }
    }
    return null;
  }
  const { turn } = record;
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    try {
      // Only the turn that was closed goes away. The record is read again: the relay may have recorded an
      // instruction while the evidence was collected or sent, and it has not started its own turn yet. If
      // another turn has started meanwhile, the log is its own: it is left alone.
      const p = paths(sessionId, env);
      const fresh = loadRecord(sessionId, env);
      if (fresh?.turn && fresh.turn.started_at !== turn.started_at) return;
      remove(p.log);
      if (fresh) {
        delete fresh.turn;
        if (fresh.queued.length) writeRecord(p, fresh);
        else remove(p.record);
      }
    } catch {}
  };
  try {
    return { evidence: await build(sessionId, record, turn, { env, budgetMs, now, settingsPath }), done };
  } catch (err) {
    done();
    throw err;
  }
}

async function build(sessionId, record, turn, { env, budgetMs, now, settingsPath }) {
  const requested = normLevel(turn.requested);
  const ceiling = ceilingFor(env.CLAUDE_PROJECT_DIR || record.dir, env, settingsPath);
  const applied = lowerLevel(requested, ceiling);
  const detailed = applied !== "light";
  const numbers = turn.instructions.map((n) => (Number.isFinite(Number(n)) ? Number(n) : n));

  const commands = readCommands(sessionId, turn.started_at, env);
  const failed = (c) => c.failed === true || c.interrupted === true || (typeof c.exit === "number" && c.exit !== 0);
  const facts = {
    turn_ms: Math.max(0, now - turn.started_at),
    commands: commands.length,
    commands_failed: commands.filter(failed).length,
    checks_run: commands.some((c) => isCheckCommand(c.command)),
  };

  const control = new AbortController();
  const timer = budgetMs > 0 ? setTimeout(() => control.abort(), budgetMs) : (control.abort(), null);
  const ctx = { dir: record.dir, env, signal: control.signal };
  const g = {}; // git facts, filled as they come: what is there when the time runs out is sent
  const withheld = { secret: 0, binary: 0, tests: 0 };
  let files, diff;
  let timedOut = false;
  try {
    // No starting point at all: nothing can be said about files, and git is not even asked.
    const after = turn.unrecorded ? { git: "error", note: NO_START_NOTE } : await snapshot(record.dir, ctx);
    const before = turn.baseline;
    if (after.timedOut) timedOut = true;
    if (after.git !== "ok") Object.assign(g, { git: after.git, git_note: after.note });
    else if (before?.git !== "ok" || !before.tree) Object.assign(g, { git: "error", git_note: "no starting point for this turn" });
    else {
      Object.assign(g, { git: "ok", branch: after.branch, head_before: before.head ?? null, head_after: after.head ?? null, commits: 0 });
      ctx.dir = after.top; // paths are relative to the top level: every comparison runs from there
      if (after.head && after.head !== before.head) {
        const range = before.head ? [`${before.head}..${after.head}`] : [after.head];
        const count = await git(["rev-list", "--count", ...range], ctx).catch((e) => (e instanceof OutOfTime ? Promise.reject(e) : "0"));
        g.commits = Number(count.trim()) || 0;
      }
      const changed = await changedFiles(before.tree, after.tree, ctx);
      g.files_changed = changed.length;
      g.insertions = changed.reduce((n, f) => n + (f.added ?? 0), 0);
      g.deletions = changed.reduce((n, f) => n + (f.deleted ?? 0), 0);
      const shown = [];
      for (const f of changed) {
        const secret = isSecretPath(f.path);
        const test = isTestPath(f.path);
        if (secret) f.secret = true;
        if (test) f.test = true;
        if (secret) withheld.secret++;
        else if (f.binary) withheld.binary++;
        else if (test && applied !== "strict") withheld.tests++;
        else shown.push(f.path);
      }
      if (detailed) {
        files = changed;
        diff = "";
        diff = await diffOf(shown, before.tree, after.tree, ctx);
      }
    }
  } catch (err) {
    if (err instanceof OutOfTime) {
      timedOut = true;
      if (!g.git) Object.assign(g, { git: "error", git_note: "timed out" });
    } else if (g.git === "ok") Object.assign(g, { git: "error", git_note: "git diff failed" });
    else Object.assign(g, { git: "error", git_note: "git failed" });
  } finally {
    clearTimeout(timer);
  }

  const requestedBy = Object.fromEntries(turn.instructions.map((n) => [String(n), normLevel(turn.requested_by?.[String(n)] ?? requested)]));
  const evidence = { v: 1, instructions: numbers, requested, requested_by: requestedBy, ceiling, applied, ...g, ...facts };
  // The refresh at turn start did not finish: the starting point is the injection-time tree, so what changed
  // between the injection and the start of the turn is included.
  if (turn.baseline_from === "injection") evidence.baseline = "injection";
  if (detailed) evidence.withheld = withheld;
  if (timedOut) evidence.timed_out = true;
  if (detailed) {
    if (files) evidence.files = files;
    if (diff !== undefined) {
      const capped = capDiffByFile(diff, DIFF_CAPS[applied]);
      evidence.diff = capped.text;
      evidence.diff_chars = diff.length;
      if (capped.cut) evidence.diff_cut = capped.cut;
    }
    evidence.command_list = commands.map((c) => ({
      command: applied === "strict" ? maskCommand(c.command) : maskCommand(c.command).slice(0, COMMAND_CUT),
      exit: typeof c.exit === "number" ? c.exit : null,
      ...(c.interrupted ? { interrupted: true } : {}),
    }));
  }
  return evidence;
}
