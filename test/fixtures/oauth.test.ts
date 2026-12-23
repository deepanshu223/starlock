import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fakeOAuth } from "./fake-oauth.ts";
import { makeTempHub } from "../helpers/temp-hub.ts";
import { runHttpFake } from "../helpers/live-backend.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
test("local issuer validates PKCE and resource, rotates refresh tokens and serves an authenticated MCP call", async (t) => {
    const h = makeTempHub(t), options = h.file("issuer.json"), scenario = h.file("backend.json");
    writeFileSync(options, "{}");
    const issuer = await fakeOAuth(options);
    t.after(() => issuer.close());
    const backend = await runHttpFake(t, (() => {
        writeFileSync(scenario, JSON.stringify({ tools: [], auth: { require_bearer: true, issuer: issuer.origin } }));
        return { ...h.env, FAKE_SCENARIO: scenario, FAKE_JOURNAL: h.file("requests.jsonl") };
    })());
    const resource = backend + "/mcp", redirect = "http://127.0.0.1:12345/auth/callback";
    const config = (opts: object) => writeFileSync(options, JSON.stringify({ resource, rotate: true, expires_in: 6, ...opts }));
    config({});
    const get = (p: string) => fetch(issuer.origin + p);
    assert.deepEqual((await (await get("/.well-known/oauth-protected-resource")).json()).authorization_servers, [issuer.origin]);
    assert.equal((await get("/.well-known/oauth-authorization-server")).status, 200);
    config({ oidc_only: true });
    assert.equal((await get("/.well-known/oauth-authorization-server")).status, 404);
    assert.equal((await (await get("/.well-known/openid-configuration")).json()).issuer, issuer.origin);
    const registration = await fetch(issuer.origin + "/register", { method: "POST", body: JSON.stringify({ redirect_uris: [redirect] }) });
    const client = (await registration.json()).client_id;
    assert.equal(issuer.counts.registrations, 1);
    const verifier = randomBytes(32).toString("base64url"), challenge = createHash("sha256").update(verifier).digest("base64url");
    async function code() {
        const auth = new URL("/authorize", issuer.origin);
        auth.search = new URLSearchParams({ client_id: client, redirect_uri: redirect, resource,
            state: "fixture-state", code_challenge: challenge, code_challenge_method: "S256" }).toString();
        const res = await fetch(auth, { redirect: "manual" });
        assert.equal(res.status, 302);
        const url = new URL(res.headers.get("location")!);
        assert.equal(url.searchParams.get("state"), "fixture-state");
        return url.searchParams.get("code")!;
    }
    const exchange = (p: Record<string, string>) => fetch(issuer.origin + "/token", { method: "POST", body: new URLSearchParams({ client_id: client, resource, ...p }) });
    const login = (code: string, v = verifier, r = resource) => exchange({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: v, resource: r });
    const refreshed = (rt: string) => exchange({ grant_type: "refresh_token", refresh_token: rt });
    assert.equal((await (await login(await code(), "wrong")).json()).error, "invalid_grant");
    assert.equal((await (await login(await code(), verifier, "wrong")).json()).error, "invalid_grant");
    const firstCode = await code(), token = await (await login(firstCode)).json();
    assert.equal(token.expires_in, 6);
    assert.equal((await (await login(firstCode)).json()).error, "invalid_grant");
    const unauth = await fetch(resource);
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get("www-authenticate")!, /resource_metadata/);
    const mcp = new Client({ name: "test-client", version: "1" });
    try {
        await mcp.connect(new StreamableHTTPClientTransport(new URL(resource), { requestInit: { headers: { Authorization: "Bearer " + token.access_token } } }));
        assert.deepEqual((await mcp.listTools()).tools, []);
    }
    finally {
        await mcp.close();
    }
    config({ network_failures: 1 });
    await assert.rejects(refreshed(token.refresh_token), /fetch failed/);
    config({ delay_ms: 10 });
    const next = await (await refreshed(token.refresh_token)).json();
    assert.notEqual(next.refresh_token, token.refresh_token);
    assert.equal((await (await refreshed(token.refresh_token)).json()).error, "invalid_grant");
    for (const error of ["invalid_client", "invalid_grant"]) {
        config({ error });
        assert.equal((await (await refreshed(next.refresh_token)).json()).error, error);
    }
    assert.equal(issuer.counts.refreshes, 5);
});
