// Preloaded (node --import) into every process the tests start. The plugin finds the user's settings file from
// the home folder of the account (os.userInfo(), on purpose: no environment variable can move it), so without
// this a hook or a relay started by a test would read the real settings of whoever runs the tests, and send to
// the address written there. Here the account's home folder becomes the one PASSE_PLAT_TEST_ACCOUNT_HOME names,
// or a folder that does not exist when the variable is absent: never the real one.
// This file is test code: nothing in the plugin loads it, and the plugin reads no such variable.
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";

const home = process.env.PASSE_PLAT_TEST_ACCOUNT_HOME || "/nonexistent-passe-plat-test-home";
const real = os.userInfo;
os.userInfo = (...args) => ({ ...real(...args), homedir: home });
syncBuiltinESMExports();
