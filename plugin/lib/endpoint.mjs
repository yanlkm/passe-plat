// Where the plugin sends: the Worker address, checked against the user's own settings file.
// The address comes to a hook or to the relay in an environment variable, and a project's settings can set
// environment variables. So, like the evidence ceiling, it is checked against what the user's settings file
// says: when that file gives `relay_url`, nothing is ever sent anywhere else. Node built-ins only.
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

/**
 * The user's own settings file. The home folder comes from the account database, not from HOME or any other
 * environment variable: a project can set environment variables for a session, it cannot change this.
 */
export function userSettingsPath() {
  try {
    return join(userInfo().homedir, ".claude", "settings.json");
  } catch {
    return null;
  }
}

const trimmed = (url) => (typeof url === "string" ? url.trim().replace(/\/+$/, "") : "");

/**
 * Every `relay_url` the user's settings file gives this plugin (`pluginConfigs`, the entries named `passe-plat`
 * or `passe-plat@…`), without trailing slash, in the file's order. File missing, unreadable, or no such option:
 * an empty list.
 */
export function settingsRelayUrls(settingsPath = userSettingsPath()) {
  let configs;
  try {
    configs = JSON.parse(readFileSync(settingsPath, "utf8")).pluginConfigs;
  } catch {
    return [];
  }
  if (!configs || typeof configs !== "object") return [];
  const urls = [];
  for (const [key, entry] of Object.entries(configs)) {
    if (key !== "passe-plat" && !key.startsWith("passe-plat@")) continue;
    const url = trimmed(entry?.options?.relay_url);
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** True for an address the plugin may send to: https anywhere, http only on this machine. */
export function allowedUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname.toLowerCase());
}

/**
 * The address to send to, without trailing slash.
 *  - The user's settings file gives one or more `relay_url`: the one the environment names when it is among
 *    them, the first of the file otherwise. An address that only the environment gives is never used.
 *  - The file gives none (missing, unreadable, option not there): the address of the environment, as before.
 *  - Then the scheme: https, or http for localhost / 127.0.0.1 / [::1] only.
 * Returns { base, reason }: `base` is "" when nothing may be sent, and `reason` then says why in fixed words
 * (never the address). `overridden` is true when the environment named another address than the file.
 */
export function relayBase(fromEnv, settingsPath = userSettingsPath()) {
  const asked = trimmed(fromEnv);
  const mine = settingsRelayUrls(settingsPath);
  const base = mine.length ? (mine.includes(asked) ? asked : mine[0]) : asked;
  const overridden = Boolean(mine.length && asked && asked !== base);
  if (!base) return { base: "", reason: "relay_url is not configured", overridden };
  if (!allowedUrl(base)) return { base: "", reason: "relay_url must be https (http is accepted for localhost, 127.0.0.1 and [::1] only)", overridden };
  return { base, reason: null, overridden };
}
