import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { advertised } from "../../ops/index.ts";
import { isObject, showsForms, type Asker, type Dict } from "../../contracts/index.ts";
type Dispatch = (name: string, p: unknown, ctx?: { asker?: Asker }) => Promise<Dict>;
export type Clients = { remember(session: string, capabilities: unknown, name: string): void; get(session: string): { capabilities: unknown; name: string } | undefined };
// The name a client gave at initialize, for messages and logs. It is the client's own text, so it is kept short and plain.
function clientName(info: unknown) {
    if (!isObject(info))
        return "The client";
    const name = [info.title ?? info.name, info.version].filter(x => typeof x === "string" && x).join(" ").replace(/[^\x20-\x7e]/g, "").slice(0, 80).trim();
    return name || "The client";
}
// Answers to forms the hub sent a client arrive as separate POSTs. They are matched to the waiting call by our own ids.
export function makeReplies() {
    const waiting = new Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }>();
    return {
        wait(id: string, ms: number) {
            return new Promise<unknown>((resolve, reject) => {
                const timer = setTimeout(() => { waiting.delete(id); reject(new Error("No answer from the client")); }, ms).unref();
                waiting.set(id, { resolve, reject, timer });
            });
        },
        cancel(id: string) {
            const w = waiting.get(id);
            if (w) { clearTimeout(w.timer); waiting.delete(id); w.reject(new Error("The client went away")); }
        },
        settle(message: unknown) {
            if (!isObject(message) || typeof message.id !== "string" || message.method !== undefined || !("result" in message || "error" in message))
                return false;
            const w = waiting.get(message.id);
            if (!w)
                return false;
            clearTimeout(w.timer);
            waiting.delete(message.id);
            if ("error" in message)
                w.reject(new Error("The client could not show the form"));
            else
                w.resolve(message.result);
            return true;
        }
    };
}
export type Replies = ReturnType<typeof makeReplies>;
export async function mcp(req: IncomingMessage, res: ServerResponse, body: unknown, version: string, dispatch: Dispatch, clients: Clients, replies: Replies, waitMs: number) {
    const msg = isObject(body) ? body : undefined, session = req.headers["mcp-session-id"];
    // The door keeps no state, so a client that can show forms is recognised by an advisory session id given at
    // initialize, or by capabilities sent with the request itself. Unknown ids are never refused.
    let forms = false, client = "The client";
    if (msg?.method === "initialize") {
        const caps = isObject(msg.params) ? msg.params.capabilities : undefined;
        if (showsForms(caps)) {
            const id = randomUUID();
            clients.remember(id, caps, clientName(isObject(msg.params) ? msg.params.clientInfo : undefined));
            res.setHeader("Mcp-Session-Id", id);
        }
    }
    else {
        const known = typeof session === "string" ? clients.get(session) : undefined;
        if (known) {
            forms = showsForms(known.capabilities);
            client = known.name;
        }
        const meta = isObject(msg?.params) && isObject(msg.params._meta) ? msg.params._meta["io.modelcontextprotocol/clientCapabilities"] : undefined;
        forms ||= showsForms(meta);
    }
    const streaming = forms && msg?.method === "tools/call";
    const server = new Server({ name: "starlock", version }, { capabilities: { tools: { listChanged: false } }, instructions: "Find backend tools with hub_find_tools, inspect their arguments with hub_describe_tool, then use call_tool." });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: !streaming });
    const sent = new Set<string>();
    res.once("close", () => { for (const id of sent) replies.cancel(id); void server.close().catch(() => { }); });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: advertised }));
    server.setRequestHandler(CallToolRequestSchema, async (r, extra) => {
        const asker: Asker | undefined = streaming ? { client, ask: async (backend, _tool, requests) => {
            const answers: Record<string, unknown> = {};
            for (const [key, request] of Object.entries(requests)) {
                const params = request.params ?? {};
                if ((params.mode ?? "form") !== "form")
                    return undefined;
                const id = "starlock-elicit-" + randomUUID();
                sent.add(id);
                const reply = replies.wait(id, waitMs);
                await transport.send({ jsonrpc: "2.0", id, method: "elicitation/create",
                    params: { mode: "form", message: backend + " asks: " + String(params.message ?? "approval requested"), requestedSchema: params.requestedSchema } } as never,
                    { relatedRequestId: extra.requestId });
                answers[key] = await reply;
            }
            return answers;
        } } : undefined;
        const env = await dispatch(r.params.name, r.params.arguments, { asker });
        return { content: [{ type: "text", text: JSON.stringify(env) }], structuredContent: env, isError: !env.ok };
    });
    req.headers.accept = "application/json, text/event-stream";
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
}
