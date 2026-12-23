import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
export const fixturePath = (name: string) => fileURLToPath(new URL("../fixtures/" + name + ".ts", import.meta.url));
export async function runHttpFake(t: TestContext, env: Record<string, string>) {
    const child = spawn(process.execPath, [fixturePath("fake-mcp-http")], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const ended = once(child, "exit");
    t.after(async () => { if (child.exitCode === null && child.signalCode === null)
        child.kill(); await ended; });
    let error = "";
    child.stderr.on("data", b => { error += b; });
    const lines = createInterface({ input: child.stdout });
    const first = await Promise.race([
        once(lines, "line").then(([v]) => String(v)), ended.then(() => { throw new Error("Fixture exited: " + error); })
    ]);
    const m = /^LISTENING (\d+)$/.exec(first);
    if (!m)
        throw new Error("Unexpected startup: " + first);
    return "http://127.0.0.1:" + m[1];
}
