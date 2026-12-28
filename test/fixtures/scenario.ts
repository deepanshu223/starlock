import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, PingRequestSchema, McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import type { Tool, CallToolResult, JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
export type Fail = {
    kind: "crash";
} | {
    kind: "hang";
} | {
    kind: "reset";
} | {
    kind: "isError";
    text: string;
} | {
    kind: "rpc";
    code: number;
    message: string;
} | {
    kind: "http";
    status: number;
    body?: string;
    content_type?: string;
    www_authenticate?: string;
} | {
    kind: "after";
    calls: number;
    then: Fail;
};
export type Generated = {
    items: number;
    seed: number;
    shape: "tracker" | "chat" | "files";
};
export type FixtureTool = Tool & {
    fail?: Fail;
    delay_ms?: number;
    respond?: {
        json?: unknown;
        text?: string;
        content?: CallToolResult["content"];
        structured?: Record<string, unknown>;
        generate?: Generated;
    };
};
export type Scenario = {
    tools: FixtureTool[];
    startup?: {
        delay_ms?: number;
        crash?: boolean;
        exit_code?: number;
    };
    ping?: "ok" | "unsupported" | "hang";
    list_page_size?: number;
    expire_session_once_on_tool?: string;
    list_changed_after_ms?: number;
    stderr?: {
        lines_per_s: number;
        text?: string;
        ansi?: boolean;
    };
    grandchild?: {
        ignore_sigterm: boolean;
        detached?: boolean;
    };
    auth?: {
        require_bearer: true;
        issuer: string;
    };
};
export function generate(g: Generated) {
    let seed = g.seed;
    return Array.from({ length: g.items }, (_, i) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        switch (g.shape) {
            case "tracker": return { id: i, fields: { summary: "Item " + seed, status: { name: "open" } } };
            case "chat": return { id: i, text: "Message " + seed };
            case "files": return { path: "notes/" + seed + ".txt", size: i };
        }
    });
}
export function readScenario(): Scenario {
    if (!process.env.FAKE_SCENARIO)
        throw new Error("Set FAKE_SCENARIO to the test scenario file");
    return JSON.parse(readFileSync(process.env.FAKE_SCENARIO, "utf8"));
}
export function journal(event: object) {
    if (process.env.FAKE_JOURNAL)
        appendFileSync(process.env.FAKE_JOURNAL, JSON.stringify(event) + "\n");
}
export async function startup() {
    const { startup, stderr } = readScenario();
    if (startup?.delay_ms)
        await delay(startup.delay_ms);
    if (startup?.crash)
        process.exit(startup.exit_code ?? 1);
    if (stderr && stderr.lines_per_s > 0)
        setInterval(() => process.stderr.write((stderr.ansi ? "\x1b[33m"+(stderr.text??"fixture")+"\x1b[0m" : stderr.text??"fixture")+"\n"), 1000 / stderr.lines_per_s).unref();
}
export function callsState() {
    const counts = new Map<string, number>();
    return {
        add(name: string) { counts.set(name, (counts.get(name) ?? 0) + 1); },
        peek(tool: FixtureTool | undefined) {
            let f = tool?.fail;
            while (f?.kind === "after")
                f = (counts.get(tool!.name) ?? 0) >= f.calls ? f.then : undefined;
            return f;
        }
    };
}
export async function serveFixture(transport: Transport, calls: ReturnType<typeof callsState>, closeLink: () => void) {
    const server = new Server({ name: "test-backend", version: "1" }, { capabilities: { tools: { listChanged: true } } });
    server.setRequestHandler(PingRequestSchema, async (_request, extra) => {
        const ping = readScenario().ping;
        if (ping === "unsupported")
            throw new McpError(ErrorCode.MethodNotFound, "ping unsupported");
        if (ping === "hang")
            await new Promise<void>(r => extra.signal.addEventListener("abort", () => r(), { once: true }));
        return {};
    });
    server.setRequestHandler(ListToolsRequestSchema, req => {
        const s = readScenario(), offset = Number(req.params?.cursor ?? 0);
        const end = offset + (s.list_page_size || s.tools.length);
        const tools = s.tools.slice(offset, end).map(({ respond, fail, delay_ms, ...tool }) => tool);
        return end < s.tools.length ? { tools, nextCursor: String(end) } : { tools };
    });
    server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
        const tool = readScenario().tools.find(t => t.name === req.params.name);
        if (!tool)
            throw new McpError(ErrorCode.InvalidParams, "Unknown fixture tool");
        const f = calls.peek(tool);
        calls.add(tool.name);
        if (tool.delay_ms)
            await delay(tool.delay_ms, undefined, { signal: extra.signal });
        if (f) {
            if (f.kind === "crash")
                process.exit(1);
            if (f.kind === "reset") {
                closeLink();
                throw new Error("reset");
            }
            if (f.kind === "hang")
                await new Promise<void>(r => extra.signal.addEventListener("abort", () => r(), { once: true }));
            if (f.kind === "rpc")
                throw new McpError(f.code, f.message);
            if (f.kind === "isError")
                return { content: [{ type: "text", text: f.text }], isError: true };
            if (f.kind === "http")
                throw new McpError(ErrorCode.InternalError, "HTTP failures require an HTTP fixture");
        }
        const r = tool.respond;
        const value = r?.generate ? generate(r.generate) : r && "json" in r ? r.json : r?.structured ?? req.params.arguments ?? {};
        return { content: r?.content ?? [{ type: "text", text: r?.text ?? JSON.stringify(value) }],
            ...(r?.structured ? { structuredContent: r.structured } : {}) };
    });
    const boundStart = transport.start.bind(transport);
    transport.start = async () => {
        const handler = transport.onmessage!;
        transport.onmessage = (msg: JSONRPCMessage, extra) => { journal(msg); handler(msg, extra); };
        await boundStart();
    };
    let timer: NodeJS.Timeout | undefined;
    // Over Streamable HTTP a notification reaches the client only once it has opened its event stream, and one sent
    // earlier is dropped. Keep announcing the change until the connection closes, so a slow machine cannot lose it.
    server.oninitialized = () => {
        const ms = readScenario().list_changed_after_ms;
        if (ms !== undefined)
            timer = setInterval(() => void server.sendToolListChanged().catch(() => { }), Math.max(ms, 10)).unref();
    };
    server.onclose = () => clearInterval(timer);
    await server.connect(transport);
    return server;
}
