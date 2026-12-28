import { createServer, type IncomingMessage } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { journal } from "./scenario.ts";
type Options = {
    resource?: string;
    oidc_only?: boolean;
    expires_in?: number;
    rotate?: boolean;
    // Leave the refresh token out of refresh replies, as providers that do not rotate it do.
    omit_refresh?: boolean;
    delay_ms?: number;
    error?: string;
    network_failures?: number;
};
export async function fakeOAuth(scenario: string) {
    const clients = new Map<string, string[]>(), codes = new Map<string, {
        challenge: string;
        client: string;
        resource: string;
        redirect: string;
    }>();
    const refresh = new Map<string, {
        client: string;
        resource: string;
    }>(), access = new Map<string, number>();
    let failed = 0, origin = "";
    const counts = { registrations: 0, tokens: 0, refreshes: 0 };
    async function body(req: IncomingMessage) { const parts: Buffer[] = []; for await (const p of req)
        parts.push(p); return Buffer.concat(parts).toString(); }
    const server = createServer(async (req, res) => {
        const json = (status: number, data: unknown) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data)); };
        try {
            const cfg: Options = JSON.parse(readFileSync(scenario, "utf8"));
            const url = new URL(req.url ?? "/", origin), u = url.searchParams, path = url.pathname;
            journal({ method: req.method, path });
            if (req.method === "GET" && path.startsWith("/.well-known/oauth-protected-resource")) {
                json(200, { resource: cfg.resource ?? origin + "/mcp", authorization_servers: [origin] });
                return;
            }
            if (req.method === "GET" && (path === "/.well-known/openid-configuration" || path === "/.well-known/oauth-authorization-server" && !cfg.oidc_only)) {
                json(200, { issuer: origin, authorization_endpoint: origin + "/authorize", token_endpoint: origin + "/token", response_types_supported: ["code"],
                    ...(path === "/.well-known/openid-configuration" ? { jwks_uri: origin + "/keys", subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"] } : {}),
                    registration_endpoint: origin + "/register", code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
                return;
            }
            if (req.method === "POST" && path === "/register") {
                const client = JSON.parse(await body(req));
                const id = randomUUID();
                if (!Array.isArray(client.redirect_uris) || !client.redirect_uris.length ||
                    !client.redirect_uris.every((r: unknown) => typeof r === "string" && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(r).hostname) && new URL(r).protocol === "http:")) {
                    json(400, { error: "invalid_redirect_uri" });
                    return;
                }
                clients.set(id, client.redirect_uris);
                counts.registrations++;
                json(201, { ...client, client_id: id, token_endpoint_auth_method: "none" });
                return;
            }
            if (req.method === "GET" && path === "/authorize") {
                const client = u.get("client_id") ?? "", redirect = u.get("redirect_uri") ?? "", resource = u.get("resource") ?? "";
                if (!clients.get(client)?.includes(redirect) || u.get("code_challenge_method") !== "S256" || !u.get("code_challenge") || !resource || (cfg.resource && cfg.resource !== resource)) {
                    json(400, { error: "invalid_request" });
                    return;
                }
                const code = randomUUID();
                codes.set(code, { client, redirect, resource, challenge: u.get("code_challenge")! });
                const next = new URL(redirect);
                next.searchParams.set("code", code);
                next.searchParams.set("state", u.get("state") ?? "");
                res.writeHead(302, { location: next.href }).end();
                return;
            }
            if (req.method === "POST" && path === "/token") {
                const p = new URLSearchParams(await body(req)), grant = p.get("grant_type"), client = p.get("client_id") ?? "", resource = p.get("resource") ?? "";
                counts.tokens++;
                if (grant === "refresh_token")
                    counts.refreshes++;
                if (cfg.delay_ms)
                    await delay(cfg.delay_ms);
                if (cfg.network_failures && failed < cfg.network_failures) {
                    failed++;
                    res.destroy();
                    return;
                }
                if (cfg.error) {
                    json(400, { error: cfg.error });
                    return;
                }
                if (!clients.has(client)) {
                    json(400, { error: "invalid_client" });
                    return;
                }
                const previous = p.get("refresh_token") ?? "";
                if (grant === "authorization_code") {
                    const code = p.get("code") ?? "", pending = codes.get(code);
                    codes.delete(code);
                    if (!pending || pending.client !== client || pending.resource !== resource || pending.redirect !== p.get("redirect_uri") ||
                        createHash("sha256").update(p.get("code_verifier") ?? "").digest("base64url") !== pending.challenge) {
                        json(400, { error: "invalid_grant" });
                        return;
                    }
                }
                else if (grant === "refresh_token") {
                    const session = refresh.get(previous);
                    if (!session || session.client !== client || session.resource !== resource) {
                        json(400, { error: "invalid_grant" });
                        return;
                    }
                    if (cfg.rotate)
                        refresh.delete(previous);
                }
                else {
                    json(400, { error: "unsupported_grant_type" });
                    return;
                }
                const token = randomUUID(), rt = grant === "refresh_token" && !cfg.rotate ? previous : randomUUID();
                const expiry = cfg.expires_in ?? 3600;
                access.set(token, Date.now() + 1000 * expiry);
                refresh.set(rt, { client, resource });
                json(200, { access_token: token, ...(grant === "refresh_token" && cfg.omit_refresh ? {} : { refresh_token: rt }), token_type: "Bearer", expires_in: expiry });
                return;
            }
            if (path === "/validate") {
                const auth = req.headers.authorization ?? "";
                json(auth.startsWith("Bearer ") && (access.get(auth.slice(7)) ?? 0) > Date.now() ? 200 : 401, {});
                return;
            }
            json(404, { error: "not_found" });
        }
        catch {
            if (!res.headersSent)
                json(400, { error: "invalid_request" });
            else
                res.end();
        }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string")
        throw new Error("Expected TCP address");
    origin = "http://127.0.0.1:" + addr.port;
    return { origin, counts, issuedTokens: () => [...access.keys(), ...refresh.keys()], close: () => new Promise<void>((resolve, reject) => {
            server.close(err => err ? reject(err) : resolve());
            server.closeAllConnections();
        }) };
}
if (import.meta.main) {
    if (!process.env.FAKE_SCENARIO)
        throw new Error("Set FAKE_SCENARIO");
    const auth = await fakeOAuth(process.env.FAKE_SCENARIO);
    console.log("LISTENING " + new URL(auth.origin).port);
}
