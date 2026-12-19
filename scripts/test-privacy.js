// Run only the offline suite. Never forward .env, NODE_OPTIONS, provider or
// deployment variables to test workers or JSX compilation.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const env = { NODE_ENV: "test" };
for (const key of ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "PATHEXT"]) {
    if (process.env[key]) env[key] = process.env[key];
}
const files = ["test/privacy.test.js", "test/routes.test.js", "test/browser.test.js", "test/onboarding.test.js"];
const result = spawnSync(process.execPath, ["--experimental-vm-modules", "--test", ...files],
    { cwd, env, stdio: "inherit" });
process.exitCode = result.status ?? 1;
