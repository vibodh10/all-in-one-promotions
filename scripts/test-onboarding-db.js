// No dotenv, psql service profiles, inherited database URLs or preloads.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const env = { NODE_ENV: "test" };
for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "SystemDrive", "COMSPEC", "PATHEXT"]) {
    if (process.env[name]) env[name] = process.env[name];
}
const child = spawnSync(process.execPath, ["--experimental-vm-modules", "test/postgres/run.js"], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), env, stdio: "inherit", windowsHide: true,
});
process.exitCode = child.status ?? 1;
