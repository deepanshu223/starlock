import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { makeTempHub } from "../helpers/temp-hub.ts";
import { fixturePath } from "../helpers/live-backend.ts";
test("a stdio fixture can crash at startup or spawn a grandchild for tree-cleanup tests", { timeout: 12000 }, async (t) => {
    const h = makeTempHub(t), scenario = h.file("scenario.json"), journal = h.file("journal.jsonl");
    const env = { ...h.env, FAKE_SCENARIO: scenario, FAKE_JOURNAL: journal };
    writeFileSync(scenario, JSON.stringify({ tools: [], startup: { crash: true, exit_code: 7 } }));
    const early = spawn(process.execPath, [fixturePath("fake-mcp-stdio")], { env, stdio: "ignore", windowsHide: true });
    assert.equal((await once(early, "exit"))[0], 7);
    writeFileSync(scenario, JSON.stringify({ tools: [], grandchild: { ignore_sigterm: true } }));
    const transport = new StdioClientTransport({ command: process.execPath, args: [fixturePath("fake-mcp-stdio")], env, stderr: "pipe" });
    const client = new Client({ name: "fixture-check", version: "1" });
    let pid: number | undefined;
    try {
        await client.connect(transport);
        pid = readFileSync(journal, "utf8").trim().split("\n").map(l => JSON.parse(l)).find(r => r.event === "grandchild")?.pid;
        assert.ok(pid && pid !== process.pid && pid !== transport.pid);
        assert.doesNotThrow(() => process.kill(pid!, 0));
        if (process.platform !== "win32") {
            process.kill(pid, "SIGTERM");
            await delay(35);
            assert.doesNotThrow(() => process.kill(pid!, 0));
        }
        await client.close();
        // Windows may reap the child with its parent's job. POSIX leaves it alive.
        if (process.platform !== "win32")
            assert.doesNotThrow(() => process.kill(pid!, 0));
    }
    finally {
        if (pid)
            try {
                process.kill(pid, "SIGKILL");
            }
            catch (e) {
                if ((e as NodeJS.ErrnoException).code !== "ESRCH")
                    throw e;
            }
        await client.close();
    }
});
