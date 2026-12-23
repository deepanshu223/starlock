import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
const base = realpathSync(tmpdir()), isolated = mkdtempSync(join(base, "starlock-suite-"));
try {
    const result = spawnSync(process.execPath, ["--test", "test/**/*.test.ts"], {
        stdio: "inherit", windowsHide: true, env: { ...process.env, STARLOCK_DEV:"1", STARLOCK_TEST_OUTER_HOME: homedir(), HOME: isolated, USERPROFILE: isolated }
    });
    if (result.error)
        throw result.error;
    process.exitCode = result.status ?? 1;
}
finally {
    if (dirname(isolated) !== base)
        throw new Error("Unexpected suite directory");
    rmSync(isolated, { recursive: true, force: true });
}
