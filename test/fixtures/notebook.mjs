import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "notebook", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: ["read", "save"].map(name => ({
    name, inputSchema: { type: "object" }, annotations: { readOnlyHint: name === "read" }
})) }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const args = params.arguments ?? {}, file = process.env.NOTE;
    // `late` delays the write itself, so it can land after the hub has stopped waiting.
    if (params.name === "save" && args.late) await delay(args.late);
    if (params.name === "save") writeFileSync(file, String(args.value));
    const note = readFileSync(file, "utf8");
    appendFileSync(process.env.JOURNAL, params.name + "\n");
    if (args.slow) await delay(800);
    if (args.fail) return { content: [{ type: "text", text: "confirmation failed" }], isError: true };
    const account = { "fixture-secret-one": "one", "fixture-secret-two": "two", "fixture-secret-three": "three" }[process.env.CREDENTIAL];
    return { content: [{ type: "text", text: JSON.stringify({ account, note }) }] };
});
await server.connect(new StdioServerTransport());
