import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { Config } from "../../config/index.ts";
import { HubError, isObject, parseExact, unsafeInteger } from "../../contracts/index.ts";
type Handler = (req: IncomingMessage, res: ServerResponse, body: unknown) => Promise<void>;
export async function listen(cfg: Config, auth: {
    login(n: string): Promise<string>;
    complete(q: URLSearchParams): Promise<string>;
}, version: string, handle: Handler) {
    const { host, port } = cfg.hub.server, started = Date.now();
    const hosts = new Set(["localhost:" + port, "127.0.0.1:" + port, "[::1]:" + port]);
    const listener = createServer(async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        const json = (status: number, data: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data)); };
        try {
            if (!hosts.has((req.headers.host ?? "").toLowerCase())) {
                json(403, { error: "forbidden", reason: "host" });
                return;
            }
            const url = new URL(req.url ?? "/", "http://localhost"), path = url.pathname, callback = path === "/auth/callback";
            if (!callback && req.headers.origin !== undefined && ![...hosts].some(h => req.headers.origin === "http://" + h)) {
                json(403, { error: "forbidden", reason: "origin" });
                return;
            }
            if (req.method === "GET" && path === "/health") {
                json(200, { ok: true, name: "starlock", version, uptime_s: Math.floor((Date.now() - started) / 1000) });
                return;
            }
            if (path.startsWith("/auth/")) {
                if (req.method !== "GET") {
                    res.setHeader("Allow", "GET");
                    json(405, { error: "method_not_allowed" });
                    return;
                }
                res.setHeader("Referrer-Policy", "no-referrer");
                res.setHeader("Content-Security-Policy", "default-src 'none'");
                res.setHeader("X-Frame-Options", "DENY");
                if (callback) {
                    const n = await auth.complete(url.searchParams);
                    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end("Signed in to " + n + ". You can close this tab.");
                    return;
                }
                if (![undefined, "same-origin", "none"].includes(req.headers["sec-fetch-site"] as string | undefined)) {
                    json(403, { error: "forbidden", reason: "cross_site" });
                    return;
                }
                const location = await auth.login(decodeURIComponent(path.slice(6)));
                res.writeHead(302, { Location: location }).end();
                return;
            }
            if (path !== "/mcp") {
                json(404, { error: "not_found" });
                return;
            }
            // Each request is independent. A pooled old socket can reset the first call after a restart.
            res.setHeader("Connection", "close");
            if (req.method !== "POST") {
                res.setHeader("Allow", "POST");
                json(405, { error: "method_not_allowed" });
                return;
            }
            if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
                json(415, { error: "unsupported_media_type" });
                return;
            }
            const cap = 4 * 1024 * 1024;
            let size = 0;
            const chunks: Buffer[] = [];
            if (Number(req.headers["content-length"]) > cap) {
                res.setHeader("Connection", "close");
                json(413, { error: "payload_too_large" });
                return;
            }
            for await (const chunk of req) {
                size += chunk.length;
                if (size > cap) {
                    res.setHeader("Connection", "close");
                    json(413, { error: "payload_too_large" });
                    return;
                }
                chunks.push(chunk);
            }
            let body;
            try {
                body = parseExact(Buffer.concat(chunks).toString("utf8"));
            }
            catch {
                json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
                return;
            }
            // Only arguments are refused for large integers; a JSON-RPC id is parsed as usual.
            const id = isObject(body) ? unsafeInteger(body.id) : undefined;
            if (id && isObject(body))
                body.id = Number(id.digits);
            await handle(req, res, body);
        }
        catch (e) {
            if (res.headersSent) {
                res.end();
                return;
            }
            if (e instanceof HubError)
                json(e.detail.class === "not_found" ? 404 : e.detail.class === "upstream_error" ? 502 : 400, { error: e.message });
            else
                json(502, { error: "Request failed; check the backend connection or start sign-in again" });
        }
    });
    listener.headersTimeout = 30000;
    listener.requestTimeout = 0;
    listener.listen(port, host);
    await once(listener, "listening");
    return listener;
}
