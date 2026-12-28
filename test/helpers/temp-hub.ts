import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import type { TestContext } from "node:test";
export function guardHome(candidate: string, realHome = homedir()) {
    if (realpathSync(candidate) === realpathSync(realHome))
        throw new Error("Refusing to use the real home directory in a test");
}
export function makeTempHub(t: TestContext, options: {
    config?: unknown;
    dotenv?: string;
} = {}) {
    // The native form expands short 8.3 names (as on CI runners), so test paths match the long paths the hub resolves.
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), "starlock-test-"));
    t.after(() => {
        if (dirname(root) !== realpathSync.native(tmpdir()))
            throw new Error("Unexpected test directory");
        rmSync(root, { recursive: true, force: true });
    });
    const home = join(root, "home"), data = join(root, "data"), config = join(root, "config.json");
    mkdirSync(home);
    mkdirSync(data);
    guardHome(home);
    writeFileSync(config, JSON.stringify(options.config ?? { hub: { data_dir: data }, servers: {} }));
    if (options.dotenv !== undefined)
        writeFileSync(join(root, ".env"), options.dotenv, { mode: 0o600 });
    const env: Record<string, string> = { HOME: home, USERPROFILE: home, STARLOCK_CONFIG: config, STARLOCK_DEV:"1" };
    for (const key of ["PATH", "SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR", "LANG"]) {
        const v = process.env[key];
        if (v)
            env[key] = v;
    }
    return { root, home, data, config, env, file: (name: string) => resolve(root, name) };
}
export async function freePort() {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string")
        throw new Error("Expected a TCP port");
    await new Promise<void>((ok, fail) => server.close(e => e ? fail(e) : ok()));
    return addr.port;
}
