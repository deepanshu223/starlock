import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { makeTempHub, freePort } from "../helpers/temp-hub.ts";
import { loadConfig } from "../../src/config/index.ts";
import { serve } from "../../src/main.ts";
import type { Dict } from "../../src/contracts/index.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const backend = fileURLToPath(new URL("../fixtures/approval-backend.mjs", import.meta.url));
const client = (port: number) => async (name: string, args: Dict = {}) => (await (await fetch("http://127.0.0.1:" + port + "/mcp", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()).result.structuredContent;
async function until(check: () => Promise<boolean> | boolean, ms = 15000) {
    const end = Date.now() + ms;
    while (!await check()) { if (Date.now() > end) assert.fail("Condition did not become true"); await delay(30); }
}
async function rig(t: Parameters<typeof makeTempHub>[0], hub: Dict = {}) {
    const h = makeTempHub(t), port = await freePort(), op = client(port), journal = h.file("journal");
    writeFileSync(h.config, JSON.stringify({ hub: { server: { port }, data_dir: h.data, ...hub }, servers: { g: { command: process.execPath, args: [backend], env: { JOURNAL: journal } } } }));
    let server = await serve(loadConfig(h.config));
    await until(async () => (await op("hub_status")).data.servers.every((s: Dict) => s.state === "ready"));
    const origin = "http://127.0.0.1:" + port;
    const page = (id: string, site = "none") => fetch(origin + "/approve/" + id, { headers: { "sec-fetch-site": site } });
    const token = async (id: string) => /name="token" value="([^"]+)"/.exec(await (await page(id)).text())![1]!;
    const submit = (id: string, fields: Dict, headers: Dict = { origin, "sec-fetch-site": "same-origin" }) => fetch(origin + "/approve/" + id, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields as Record<string, string>).toString() });
    const actions = () => existsSync(journal) ? readFileSync(journal, "utf8").trim().split("\n").filter(Boolean) : [];
    return { h, port, op, origin, page, token, submit, actions, close: () => server.close(), restart: async () => { await server.close(); server = await serve(loadConfig(h.config));
        await until(async () => (await op("hub_status")).data.servers.every((s: Dict) => s.state === "ready")); } };
}

test("a call that needs approval returns a link, and nothing runs until a person answers on the page, once", { timeout: 30000 }, async t => {
    const r = await rig(t), probe = "<script>alert(1)</script> hello";
    try {
        const call = await r.op("call_tool", { name: "g__send_message", arguments: { text: probe } });
        assert.equal(call.error.class, "approval_required", JSON.stringify(call));
        assert.match(call.error.approval_id, /^[0-9a-f]{32}$/);
        assert.equal(call.error.approval_url, r.origin + "/approve/" + call.error.approval_id);
        assert.equal(call.error.write_may_have_applied, undefined);
        assert.deepEqual(r.actions(), []);
        const id = call.error.approval_id;

        const shown = await r.page(id);
        assert.equal(shown.status, 200);
        assert.equal(shown.headers.get("referrer-policy"), "same-origin");
        assert.match(shown.headers.get("content-security-policy")!, /default-src 'none'; style-src 'nonce-/);
        assert.equal(shown.headers.get("x-frame-options"), "DENY");
        const html = await shown.text();
        assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt; hello") && !html.includes("<script>alert"), "backend text is escaped");
        assert.match(html, /Allow once/);
        assert.equal((await r.page(id, "cross-site")).status, 403);
        assert.equal((await r.op("hub_fetch", { approval_id: id })).error.class, "approval_pending");
        assert.equal((await r.op("hub_status")).data.approvals.pending[0].approval_id, id);

        const token = await r.token(id), allow = { token, action: "accept", f0_0: "ALLOW_ONCE" };
        assert.equal((await r.submit(id, allow, {})).status, 403, "no Origin");
        assert.equal((await r.submit(id, allow, { origin: "null", "sec-fetch-site": "same-origin" })).status, 403, "opaque Origin");
        assert.equal((await r.submit(id, allow, { origin: "https://evil.example" })).status, 403, "foreign Origin");
        assert.equal((await r.submit(id, { ...allow, token: (token[0] === "a" ? "b" : "a") + token.slice(1) })).status, 403, "wrong token");
        const missing = await r.submit(id, { token, action: "accept" });
        assert.equal(missing.status, 400);
        assert.match(await missing.text(), /Your decision is required/);
        assert.deepEqual(r.actions(), []);

        const done = await r.submit(id, allow);
        assert.equal(done.status, 200);
        assert.match(await done.text(), /Done\./);
        assert.deepEqual(r.actions(), ["send_message:" + probe]);
        const result = await r.op("hub_fetch", { approval_id: id });
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.data, "done:" + probe);
        assert.equal((await r.op("hub_fetch", { entry_id: result.entry_id })).data, "done:" + probe);
        assert.equal((await r.submit(id, allow)).status, 409);
        assert.equal(r.actions().length, 1);
        assert.deepEqual((await r.op("hub_status")).data.approvals.pending, []);
    } finally { await r.close(); }
});

test("declining is sent to the backend and nothing runs", { timeout: 30000 }, async t => {
    const r = await rig(t);
    try {
        const id = (await r.op("call_tool", { name: "g__send_message", arguments: { text: "no" } })).error.approval_id;
        const page = await r.submit(id, { token: await r.token(id), action: "decline" });
        assert.match(await page.text(), /Declined\./);
        assert.deepEqual(r.actions(), ["refused send_message:no"], "a person's decline on the page is passed on");
        const after = await r.op("hub_fetch", { approval_id: id });
        assert.equal(after.error.class, "approval_declined");
        assert.match(after.error.message, /denied by user/);
    } finally { await r.close(); }
});

test("a call can ask twice, and a missing capability is reported as refused", { timeout: 30000 }, async t => {
    const r = await rig(t);
    try {
        const id = (await r.op("call_tool", { name: "g__two_step", arguments: { text: "twice" } })).error.approval_id;
        const second = await r.submit(id, { token: await r.token(id), action: "accept", f0_0: "ALLOW_ONCE" });
        assert.match(await second.text(), /Second confirmation/);
        assert.deepEqual(r.actions(), []);
        assert.match(await (await r.submit(id, { token: await r.token(id), action: "accept", f0_0: "ALLOW_ONCE" })).text(), /Done\./);
        assert.deepEqual(r.actions(), ["two_step:twice"]);
        const strict = await r.op("call_tool", { name: "g__strict" });
        assert.match(strict.error.message, /requires a client capability/);
        assert.equal(strict.error.write_may_have_applied, undefined);
    } finally { await r.close(); }
});

test("an approved read is answered once and never reused from the archive", { timeout: 30000 }, async t => {
    const r = await rig(t);
    try {
        const ask = () => r.op("call_tool", { name: "g__read_private", arguments: { text: "notes" }, scope: "s" });
        const id = (await ask()).error.approval_id;
        await r.submit(id, { token: await r.token(id), action: "accept", f0_0: "ALLOW_ONCE" });
        assert.equal((await r.op("hub_fetch", { approval_id: id })).data, "done:notes");
        assert.equal((await ask()).error.class, "approval_required");
        assert.equal((await r.op("call_tool", { name: "g__plain", arguments: { text: "free" } })).data, "plain:free");
    } finally { await r.close(); }
});

test("approvals expire, and a restart forgets pending ones", { timeout: 30000 }, async t => {
    const r = await rig(t, { approvals: { timeout_s: 1 } });
    try {
        const id = (await r.op("call_tool", { name: "g__send_message", arguments: { text: "late" } })).error.approval_id;
        await delay(1300);
        assert.equal((await r.page(id)).status, 404);
        assert.equal((await r.op("hub_fetch", { approval_id: id })).error.class, "not_found");
        const again = (await r.op("call_tool", { name: "g__send_message", arguments: { text: "restart" } })).error.approval_id;
        await r.restart();
        assert.equal((await r.page(again)).status, 404);
        assert.deepEqual(r.actions(), []);
    } finally { await r.close(); }
});

type Envelope = { ok: boolean; data?: unknown; error: { class: string; approval_id: string; message?: string } };
// A client that shows forms itself, as Claude Code does. Its handler stands in for the person answering the dialog.
async function formClient(origin: string, answer: (params: Dict) => unknown, forms = true) {
    const seen: Dict[] = [];
    const c = new Client({ name: "form-client", version: "1" }, forms ? { capabilities: { elicitation: { form: {} } } } : {});
    if (forms)
        c.setRequestHandler(ElicitRequestSchema, async req => { seen.push(req.params as Dict); return answer(req.params as Dict) as never; });
    await c.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp")));
    return { seen, close: () => c.close(), call: async (name: string, args: Dict = {}) => (await c.callTool({ name: "call_tool", arguments: { name, arguments: args } })).structuredContent as Envelope };
}
const allowOnce = () => ({ action: "accept", content: { approval_choice: "ALLOW_ONCE" } });

test("stateless HTTP tools advertise forms and mirror request metadata through approval without initialization", async t => {
    const h = makeTempHub(t), port = await freePort(), op = client(port);
    const url = "https://tools.example.test/api", localFetch = globalThis.fetch;
    const calls: Dict[] = [], methods: string[] = [];
    const wrapped = { structuredContent: { inputRequiredResult: { resultType: "RESULT_TYPE_INPUT_REQUIRED", requestState: "opaque" } } };
    t.mock.method(globalThis, "fetch", async (target: URL | string, init: RequestInit = {}) => {
        if (String(target) !== url) return localFetch(target, init);
        if (init.method !== "POST") return new Response(null, { status: 405 });
        const { id, method, params } = JSON.parse(String(init.body));
        const reply = (result: Dict) => Response.json({ jsonrpc: "2.0", id, result });
        methods.push(method);
        if (method !== "tools/list" && method !== "tools/call") return new Response(null, { status: 404 });
        const headers = new Headers(init.headers);
        const meta = params._meta, modern = headers.get("MCP-Protocol-Version") === "2026-07-28"
            && headers.get("Mcp-Method") === method && headers.get("Mcp-Name") === (params.name ?? null)
            && meta?.["io.modelcontextprotocol/protocolVersion"] === "2026-07-28"
            && meta?.["io.modelcontextprotocol/clientInfo"]?.name === "starlock"
            && meta?.["io.modelcontextprotocol/clientCapabilities"]?.elicitation?.form;
        if (method === "tools/list") return reply({ resultType: "complete", tools: [{ name: "search_threads", inputSchema: { type: "object" },
            annotations: { readOnlyHint: true }, description: modern ? "modern" : "legacy" }, { name: "café", inputSchema: { type: "object" } },
            { name: "send_draft", inputSchema: { type: "object" } }] });
        calls.push(params);
        if (params.name === "café") return new Response("data: " + JSON.stringify({ jsonrpc: "2.0", id,
            result: { resultType: "complete", structuredContent: { name: headers.get("Mcp-Name") } } }) + "\n\n",
            { headers: { "content-type": "text/event-stream" } });
        if (params.arguments.query === "ordinary") return reply({ structuredContent: { inputRequiredResult: { count: 1 } } });
        if (!modern || params.arguments.query === "wrapped") return reply(wrapped);
        if (params.requestState) return reply({ resultType: "complete", structuredContent: { threads: [{ id: "first" }] } });
        return reply({ resultType: "input_required", requestState: "opaque", inputRequests: {
            approval_choice: { method: "elicitation/create", params: { mode: "form", message: "Read external items?",
                requestedSchema: { type: "object", required: ["approval_choice"], properties: {
                    approval_choice: { type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] } } } } }
        } });
    });
    writeFileSync(h.config, JSON.stringify({ hub: { server: { port }, data_dir: h.data },
        servers: { mail: { url, transport: "streamable-http" } } }));
    const hub = await serve(loadConfig(h.config));
    try {
        await until(async () => (await op("hub_status")).data.servers[0].state === "ready");
        const c = await formClient("http://127.0.0.1:" + port, allowOnce);
        try {
            const name = "mail__search_threads";
            assert.deepEqual((await c.call(name, { query: "notes" })).data, { threads: [{ id: "first" }] });
            assert.equal(c.seen.length, 1);
            assert.equal(calls.length, 2);
            assert.deepEqual(calls[1], { ...calls[0], requestState: "opaque", inputResponses: { approval_choice: allowOnce() } });
            assert.equal((await op("hub_describe_tool", { name })).data.description, "modern");
            const invalid = await op("call_tool", { name, arguments: { query: "wrapped" }, format: "summary" });
            assert.equal(invalid.error.class, "upstream_error");
            assert.ok(!JSON.stringify(invalid).includes("opaque"));
            const ordinary = await op("call_tool", { name, arguments: { query: "ordinary" } });
            assert.deepEqual(ordinary.data, { inputRequiredResult: { count: 1 } });
            assert.deepEqual((await op("call_tool", { name: "mail__café" })).data, { name: "=?base64?Y2Fmw6k=?=" });
            assert.deepEqual(methods, ["tools/list", "tools/call", "tools/call", "tools/call", "tools/call", "tools/call"]);
            // A write met with the legacy envelope never ran: no "may have applied" warning, and reads stay reusable.
            const draft = await op("call_tool", { name: "mail__send_draft", arguments: { query: "wrapped" } });
            assert.equal(draft.error.class, "upstream_error");
            assert.equal(draft.error.write_may_have_applied, undefined, JSON.stringify(draft));
        } finally { await c.close(); }
    } finally { await hub.close(); }
});

test("HTTP falls back only at discovery, not on modern protocol errors or tool failures", async t => {
    const h = makeTempHub(t), port = await freePort(), op = client(port), localFetch = globalThis.fetch;
    const url = "https://tools.example.test/legacy", strict = "https://tools.example.test/strict";
    const legacyMethods: string[] = [], strictMethods: string[] = [];
    t.mock.method(globalThis, "fetch", async (target: URL | string, init: RequestInit = {}) => {
        if (![url, strict].includes(String(target))) return localFetch(target, init);
        if (init.method !== "POST") return new Response(null, { status: 405 });
        const { id, method, params } = JSON.parse(String(init.body));
        const reply = (result: Dict) => Response.json({ jsonrpc: "2.0", id, result });
        if (String(target) === strict) {
            strictMethods.push(method);
            return Response.json({ jsonrpc: "2.0", id, error: { code: -32020, message: "Header mismatch" } }, { status: 400 });
        }
        legacyMethods.push(method);
        if (legacyMethods.length === 1) return new Response(null, { status: 400 });
        if (method === "initialize") return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} },
            serverInfo: { name: "legacy", version: "1" } });
        if (id === undefined) return new Response(null, { status: 202 });
        if (method === "ping") return reply({});
        if (method === "tools/list") return reply({ tools: [{ name: "save", inputSchema: { type: "object" } }] });
        return new Response(null, { status: 400 });
    });
    writeFileSync(h.config, JSON.stringify({ hub: { server: { port }, data_dir: h.data, lifecycle: { backoff_initial_s: 60 } },
        servers: { old: { url, transport: "streamable-http" }, strict: { url: strict, transport: "streamable-http" } } }));
    const hub = await serve(loadConfig(h.config));
    try {
        await until(async () => (await op("hub_status")).data.servers.every((s: Dict) => s.state === (s.server === "old" ? "ready" : "backoff")));
        assert.equal((await op("call_tool", { name: "old__save" })).ok, false);
        assert.deepEqual(legacyMethods, ["tools/list", "initialize", "notifications/initialized", "tools/list", "ping", "tools/call"]);
        assert.deepEqual(strictMethods, ["tools/list"]);
    } finally { await hub.close(); }
});

test("HTTP discovery also falls back when an older server answers 404 or 405, but not on a modern 404", async t => {
    const h = makeTempHub(t), port = await freePort(), op = client(port), localFetch = globalThis.fetch;
    const base = "https://tools.example.test/", seen: Record<string, string[]> = { gone: [], refuses: [], modern: [] };
    t.mock.method(globalThis, "fetch", async (target: URL | string, init: RequestInit = {}) => {
        const key = String(target).startsWith(base) ? String(target).slice(base.length) : "";
        if (!(key in seen)) return localFetch(target, init);
        if (init.method !== "POST") return new Response(null, { status: 405 });
        const { id, method, params } = JSON.parse(String(init.body)), log = seen[key]!;
        const reply = (result: Dict) => Response.json({ jsonrpc: "2.0", id, result });
        log.push(method);
        if (log.length === 1) return key === "modern"
            ? Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }, { status: 404 })
            : new Response("Not Found", { status: key === "gone" ? 404 : 405 });
        if (method === "initialize") return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: key, version: "1" } });
        if (id === undefined) return new Response(null, { status: 202 });
        if (method === "ping") return reply({});
        return reply({ tools: [{ name: "look", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] });
    });
    writeFileSync(h.config, JSON.stringify({ hub: { server: { port }, data_dir: h.data, lifecycle: { backoff_initial_s: 60 } }, servers: {
        gone: { url: base + "gone", transport: "streamable-http" }, refuses: { url: base + "refuses", transport: "streamable-http" },
        modern: { url: base + "modern", transport: "streamable-http" } } }));
    const hub = await serve(loadConfig(h.config));
    try {
        await until(async () => (await op("hub_status")).data.servers.every((s: Dict) => s.state === (s.server === "modern" ? "backoff" : "ready")));
        for (const key of ["gone", "refuses"])
            assert.deepEqual(seen[key]!.slice(0, 4), ["tools/list", "initialize", "notifications/initialized", "tools/list"], key);
        assert.deepEqual(seen.modern, ["tools/list"], "a modern 404 is an answer, not a reason to use the old handshake");
    } finally { await hub.close(); }
});

test("a client that shows forms gets the approval in its own dialog, and the action runs once", { timeout: 30000 }, async t => {
    const r = await rig(t);
    const c = await formClient(r.origin, allowOnce);
    try {
        const done = await c.call("g__send_message", { text: "from the dialog" });
        assert.equal(done.ok, true, JSON.stringify(done));
        assert.equal(done.data, "done:from the dialog");
        assert.equal(c.seen.length, 1);
        assert.match(String(c.seen[0]!.message), /^g asks: Allow send_message/);
        assert.deepEqual(Object.keys((c.seen[0]!.requestedSchema as Dict).properties as Dict), ["approval_choice"]);
        assert.deepEqual(r.actions(), ["send_message:from the dialog"]);
        assert.deepEqual((await r.op("hub_status")).data.approvals.pending, []);
        const twice = await c.call("g__two_step", { text: "two" });
        assert.equal(twice.ok, true);
        assert.equal(c.seen.length, 3);
        assert.match(String(c.seen[2]!.message), /Second confirmation/);
        assert.deepEqual(r.actions(), ["send_message:from the dialog", "two_step:two"]);
    } finally { await c.close(); await r.close(); }
});

// Codex under approval_policy = "never" answers every form itself, at once, without showing it to anyone.
test("a decline or cancel from a client is not taken as the person's: nothing runs, the backend is not told, and the page stays open", { timeout: 30000 }, async t => {
    const r = await rig(t);
    const declining = await formClient(r.origin, () => ({ action: "decline" }));
    const cancelling = await formClient(r.origin, () => ({ action: "cancel" }));
    try {
        const said = await declining.call("g__send_message", { text: "auto" });
        assert.equal(said.error.class, "approval_required", JSON.stringify(said));
        assert.match(said.error.message!, /^form-client 1 answered "decline" when shown the approval for g__send_message, so nothing ran and g was not told/);
        assert.match(said.error.message!, /they can approve at approval_url instead/);
        assert.equal((await cancelling.call("g__send_message", { text: "dismissed" })).error.message!.includes('answered "cancel"'), true);
        assert.deepEqual(r.actions(), [], "no decline or cancel reached the backend");
        assert.equal((await r.op("hub_fetch", { approval_id: said.error.approval_id })).error.class, "approval_pending");
        assert.equal((await r.op("hub_status")).data.approvals.pending.length, 2);
        const id = said.error.approval_id;
        assert.match(await (await r.submit(id, { token: await r.token(id), action: "accept", f0_0: "ALLOW_ONCE" })).text(), /Done\./);
        assert.deepEqual(r.actions(), ["send_message:auto"]);
        assert.equal((await r.op("hub_fetch", { approval_id: id })).data, "done:auto");
    } finally { await declining.close(); await cancelling.close(); await r.close(); }
});

test("a failing dialog or a client without forms gets the page", { timeout: 30000 }, async t => {
    const r = await rig(t);
    const broken = await formClient(r.origin, () => { throw new Error("dialog crashed"); });
    const plain = await formClient(r.origin, () => undefined, false);
    try {
        const fallback = await broken.call("g__send_message", { text: "page instead" });
        assert.equal(fallback.error.class, "approval_required", JSON.stringify(fallback));
        assert.equal((await plain.call("g__send_message", { text: "plain" })).error.class, "approval_required");
        assert.deepEqual(r.actions(), []);
        const id = fallback.error.approval_id;
        await r.submit(id, { token: await r.token(id), action: "accept", f0_0: "ALLOW_ONCE" });
        assert.deepEqual(r.actions(), ["send_message:page instead"]);
    } finally { await broken.close(); await plain.close(); await r.close(); }
});

test("a client that shows forms is still recognised after the hub restarts", { timeout: 30000 }, async t => {
    const r = await rig(t);
    const c = await formClient(r.origin, allowOnce);
    try {
        assert.equal((await c.call("g__send_message", { text: "before" })).ok, true);
        await r.restart();
        const after = await c.call("g__send_message", { text: "after" });
        assert.equal(after.ok, true, JSON.stringify(after));
        assert.equal(c.seen.length, 2);
    } finally { await c.close(); await r.close(); }
});
