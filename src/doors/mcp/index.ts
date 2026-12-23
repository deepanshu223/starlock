import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { advertised } from "../../ops/index.ts";
import type { Dict } from "../../contracts/index.ts";
export async function mcp(req: IncomingMessage, res: ServerResponse, body: unknown, version: string, dispatch: (name: string, p: unknown) => Promise<Dict>) {
    const server = new Server({ name: "starlock", version }, { capabilities: { tools: { listChanged: false } }, instructions: "Find backend tools with hub_find_tools, inspect their arguments with hub_describe_tool, then use call_tool." });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: advertised }));
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
        const env = await dispatch(r.params.name, r.params.arguments);
        return { content: [{ type: "text", text: JSON.stringify(env) }], structuredContent: env, isError: !env.ok };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => void server.close().catch(() => { }));
    req.headers.accept = "application/json, text/event-stream";
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
}
