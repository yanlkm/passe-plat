// What every test passes to node before the script of a hook or of the relay: see ./account-home.mjs.
import { fileURLToPath } from "node:url";

export const ISOLATE = ["--import", new URL("./account-home.mjs", import.meta.url).href];
/** The environment entry that gives the child an account home folder of the test's choosing. */
export const accountHome = (dir) => ({ PASSE_PLAT_TEST_ACCOUNT_HOME: dir });
export const helpersDir = fileURLToPath(new URL(".", import.meta.url));
