import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { makeTempHub } from "../helpers/temp-hub.ts";
import { fixturePath, runHttpFake } from "../helpers/live-backend.ts";
import type { Scenario, Fail } from "./scenario.ts";
const tool = { name: "lookup", description: "Read one item", inputSchema: { type: "object" as const } };
test("MCP fixtures exchange messages with an SDK client over stdio, HTTP and SSE", { timeout: 15000 }, async (t) => {
    const h = makeTempHub(t), path = h.file("scenario.json"), log = h.file("journal.jsonl");
    const env = { ...h.env, FAKE_SCENARIO: path, FAKE_JOURNAL: log };
    const write = (s: Scenario) => writeFileSync(path, JSON.stringify(s));
    write({ tools: [tool] });
    const origin = await runHttpFake(t, env);
    for (const [kind, transport] of [
        ["stdio", new StdioClientTransport({ command: process.execPath, args: [fixturePath("fake-mcp-stdio")], env, stderr: "pipe" })],
        // The client opens its notification stream 100 ms late, as a slow machine may: a change announced before then must
        // still arrive, so this case cannot depend on how quickly the stream opens.
        ["http", new StreamableHTTPClientTransport(new URL(origin + "/mcp"), { fetch: async (url, init) => {
            if ((init?.method ?? "GET") === "GET") await new Promise(r => setTimeout(r, 100));
            return fetch(url, init);
        } })],
        ["sse", new SSEClientTransport(new URL(origin + "/sse"))]
    ] as const) {
        write({ tools: [tool, { ...tool, name: "second" }], list_page_size: 1, list_changed_after_ms: 10 });
        const client = new Client({ name: "test-client", version: "1" });
        let notify = () => { };
        const changed = new Promise<void>(r => { notify = r; });
        client.setNotificationHandler(ToolListChangedNotificationSchema, async () => notify());
        try {
            await client.connect(transport);
            await client.ping();
            const list = await client.listTools();
            assert.equal(list.tools[0]?.name, "lookup");
            assert.ok(list.nextCursor);
            assert.equal((await client.listTools({ cursor: list.nextCursor })).tools[0]?.name, "second");
            await changed;
            assert.deepEqual((await client.callTool({ name: "lookup", arguments: { id: 42 } })).content, [{ type: "text", text: '{"id":42}' }]);
            const fail = (f: Fail) => write({ tools: [{ ...tool, fail: f }] });
            fail({ kind: "after", calls: 1, then: { kind: "isError", text: "try later" } });
            assert.equal((await client.callTool({ name: "lookup" })).isError, true);
            fail({ kind: "rpc", code: -32602, message: "invalid input" });
            await assert.rejects(client.callTool({ name: "lookup" }), /invalid input/);
            fail({ kind: "hang" });
            await assert.rejects(client.callTool({ name: "lookup" }, undefined, { timeout: 75 }), /timed out/i);
            write({ tools: [tool], ping: "unsupported" });
            await assert.rejects(client.ping(), /ping unsupported/);
            if (kind === "http") {
                fail({ kind: "http", status: 503, body: "down", content_type: "text/plain" });
                await assert.rejects(client.callTool({ name: "lookup" }), { code: 503, message: /down/ });
                fail({ kind: "reset" });
                await assert.rejects(client.callTool({ name: "lookup" }));
            }
            if (kind === "stdio") {
                fail({ kind: "crash" });
                await assert.rejects(client.callTool({ name: "lookup" }), /closed/i);
            }
        }
        finally {
            await client.close();
        }
    }
    const journal = readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l));
    assert.ok(journal.some(r => r.method === "initialize"));
    assert.equal(journal.filter(r => r.method === "tools/call" && r.params.arguments?.id === 42).length, 3);
});
