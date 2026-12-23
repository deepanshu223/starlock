import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { callsState, journal, readScenario, serveFixture, startup } from "./scenario.ts";
await startup();
const calls = callsState();
let expiredSession = false;
const streams = new Map<string, StreamableHTTPServerTransport>(), legacy = new Map<string, SSEServerTransport>();
const listener = createServer(async (req, res) => {
    try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const s = readScenario();
        if (s.auth && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
            const addr = listener.address();
            if (addr && typeof addr !== "string") {
                res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ resource: "http://127.0.0.1:" + addr.port + "/mcp", authorization_servers: [s.auth.issuer] }));
                return;
            }
        }
        if (s.auth?.require_bearer) {
            const issuer = new URL(s.auth.issuer);
            if (issuer.hostname !== "127.0.0.1")
                throw new Error("The test issuer must run on loopback");
            const auth = await fetch(new URL("/validate", issuer), { headers: { authorization: req.headers.authorization ?? "" } });
            if (!auth.ok) {
                journal({ method: req.method, path: url.pathname, status: 401 });
                res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="' + s.auth.issuer + '/.well-known/oauth-protected-resource"' }).end();
                return;
            }
        }
        if (url.pathname === "/sse" && req.method === "GET") {
            const tr = new SSEServerTransport("/messages", res);
            legacy.set(tr.sessionId, tr);
            res.once("close", () => legacy.delete(tr.sessionId));
            await serveFixture(tr, calls, () => res.destroy());
            return;
        }
        if (url.pathname !== "/mcp" && url.pathname !== "/messages") {
            res.writeHead(404).end();
            return;
        }
        let body;
        if (req.method === "POST") {
            const parts: Buffer[] = [];
            for await (const part of req)
                parts.push(part);
            body = JSON.parse(Buffer.concat(parts).toString());
            if (body.method === "tools/call") {
                const id=req.headers["mcp-session-id"];
                if(s.expire_session_once_on_tool===body.params?.name && !expiredSession && typeof id==="string" && streams.has(id)){
                    expiredSession=true;journal(body);const old=streams.get(id)!;streams.delete(id);
                    res.writeHead(404).end("Session expired");await old.close();return;
                }
                const name = body.params?.name, f = calls.peek(s.tools.find(t => t.name === name));
                if (f?.kind === "http" || f?.kind === "reset") {
                    calls.add(name);
                    journal(body);
                    const ms=s.tools.find(t=>t.name===name)?.delay_ms;if(ms)await delay(ms);
                    if (f.kind === "reset") {
                        res.destroy();
                        return;
                    }
                    res.writeHead(f.status, { "content-type": f.content_type ?? "text/plain", ...(f.www_authenticate ? { "www-authenticate": f.www_authenticate } : {}) }).end(f.body);
                    return;
                }
            }
        }
        if (url.pathname === "/messages") {
            const tr = legacy.get(url.searchParams.get("sessionId") ?? "");
            if (!tr) {
                res.writeHead(404).end();
                return;
            }
            await tr.handlePostMessage(req, res, body);
            return;
        }
        const id = req.headers["mcp-session-id"];
        let tr = typeof id === "string" ? streams.get(id) : undefined;
        if (!tr && id === undefined && body?.method === "initialize") {
            const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true, sessionIdGenerator: randomUUID,
                onsessioninitialized: id => { streams.set(id, transport); }, onsessionclosed: id => { streams.delete(id); } });
            await serveFixture(transport, calls, () => res.destroy());
            tr = transport;
        }
        if (!tr) {
            res.writeHead(id ? 404 : 400).end();
            return;
        }
        await tr.handleRequest(req, res, body);
    }
    catch (e) {
        if (!res.headersSent)
            res.writeHead(400);
        res.end(e instanceof Error ? e.message : "Invalid fixture request");
    }
});
listener.listen(0, "127.0.0.1");
await once(listener, "listening");
const addr = listener.address();
if (addr && typeof addr !== "string")
    console.log("LISTENING " + addr.port);
