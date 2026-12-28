import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { makeTempHub, freePort } from "../helpers/temp-hub.ts";
import { loadConfig } from "../../src/config/index.ts";
import { fakeOAuth } from "../fixtures/fake-oauth.ts";
import { serve } from "../../src/main.ts";
import { makeApprovals } from "../../src/calls/approvals.ts";
import type { Dict, Result } from "../../src/contracts/index.ts";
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
    // Reads what the shown form carries. submit() sends the round back with its token, as a browser would.
    const rounds = new Map<string, string | undefined>();
    const token = async (id: string) => {
        const html = await (await page(id)).text(), hidden = (name: string) => new RegExp('name="' + name + '" value="([^"]+)"').exec(html)?.[1];
        rounds.set(hidden("token")!, hidden("round"));
        return hidden("token")!;
    };
    const encode = (fields: Dict) => new URLSearchParams(Object.entries({ round: rounds.get(String(fields.token)), ...fields }).filter(([, v]) => v !== undefined) as [string, string][]).toString();
    const submit = (id: string, fields: Dict, headers: Dict = { origin, "sec-fetch-site": "same-origin" }) => fetch(origin + "/approve/" + id, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: encode(fields) });
    const actions = () => existsSync(journal) ? readFileSync(journal, "utf8").trim().split("\n").filter(Boolean) : [];
    return { h, port, op, origin, page, token, encode, submit, actions, close: () => server.close(), restart: async () => { await server.close(); server = await serve(loadConfig(h.config));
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

type Envelope = { ok: boolean; mode?: string; entry_id?: number; file?: Dict; data?: unknown; error: { class: string; approval_id: string; message?: string } };
// A client that shows forms itself, as Claude Code does. Its handler stands in for the person answering the dialog.
async function formClient(origin: string, answer: (params: Dict) => unknown, forms = true) {
    const seen: Dict[] = [];
    const c = new Client({ name: "form-client", version: "1" }, forms ? { capabilities: { elicitation: { form: {} } } } : {});
    if (forms)
        c.setRequestHandler(ElicitRequestSchema, async req => { seen.push(req.params as Dict); return answer(req.params as Dict) as never; });
    await c.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp")));
    return { seen, close: () => c.close(), call: async (name: string, args: Dict = {}, options: Dict = {}) => (await c.callTool({ name: "call_tool", arguments: { name, arguments: args, ...options } })).structuredContent as Envelope };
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

test("a read made while an approved write is running is not reused after it, from the page or the client's dialog", { timeout: 30000 }, async t => {
    const r = await rig(t), c = await formClient(r.origin, allowOnce);
    const read = () => r.op("call_tool", { name: "g__read_name", scope: "names" });
    const onPage = async (text: string) => {
        const id = (await r.op("call_tool", { name: "g__rename", arguments: { text } })).error.approval_id;
        const token = await r.token(id);
        return async () => assert.match(await (await r.submit(id, { token, action: "accept", f0_0: "ALLOW_ONCE" })).text(), /Done\./);
    };
    const inDialog = async (text: string) => async () => assert.equal((await c.call("g__rename", { text })).data, "done:" + text);
    try {
        let before = "old";
        for (const [value, prepare] of [["from the page", onPage], ["from the dialog", inDialog]] as const) {
            const approve = await prepare(value);
            assert.equal((await read()).data, before);
            const renamed = approve();
            await until(() => r.actions().includes("renaming:" + value));
            assert.equal((await read()).data, before, "the approved rename is still running");
            await renamed;
            const after = await read();
            assert.equal(after.data, value, JSON.stringify(after));
            assert.equal(after.reused, undefined);
            assert.equal((await read()).reused?.stored_at !== undefined, true, "reads are reused again once the write has finished");
            before = value;
        }
    } finally { await c.close(); await r.close(); }
});

// Makes the archive refuse one kind of row, as a full disk would, while everything else keeps working.
function refuse(archive: string, table: string) {
    const run = (sql: string) => { const db = new DatabaseSync(archive); try { db.exec(sql); } finally { db.close(); } };
    run("CREATE TRIGGER refused BEFORE INSERT ON " + table + " BEGIN SELECT RAISE(ABORT, 'refused by the test'); END");
    return () => run("DROP TRIGGER refused");
}

test("an approved write whose result cannot be stored reports that it may have applied, on every path", { timeout: 30000 }, async t => {
    const r = await rig(t), c = await formClient(r.origin, allowOnce);
    const uncertain = (error: Dict) => {
        assert.equal(error.class, "hub_error", JSON.stringify(error));
        assert.equal(error.message, "Upstream succeeded but its response could not be stored");
        assert.equal(error.write_may_have_applied, true, JSON.stringify(error));
        assert.equal(error.retryable, "unknown");
        assert.equal(error.hint, "Check whether the write happened before retrying");
    };
    try {
        const id = (await r.op("call_tool", { name: "g__send_message", arguments: { text: "page" } })).error.approval_id, token = await r.token(id);
        const allow = refuse(r.h.file("data/archive.db"), "hub_entries");
        const page = await (await r.submit(id, { token, action: "accept", f0_0: "ALLOW_ONCE" })).text();
        assert.match(page, /its response could not be stored/);
        assert.match(page, /It may already have taken effect\. Check g before trying again\./);
        const fetched = await r.op("hub_fetch", { approval_id: id });
        uncertain(fetched.error);
        assert.equal(fetched.error.approval_id, id);
        const dialog = await c.call("g__send_message", { text: "dialog" });
        assert.equal(dialog.ok, false);
        uncertain(dialog.error);
        assert.deepEqual(r.actions(), ["send_message:page", "send_message:dialog"], "each write ran once");
        allow();
        // As after any write with an uncertain outcome, reads from the server are kept but not reused for a while.
        const read = () => r.op("call_tool", { name: "g__read_name", scope: "after" });
        assert.equal((await read()).ok, true);
        assert.equal((await read()).reused, undefined);
    } finally { await c.close(); await r.close(); }
});

test("an approved write the archive refuses to begin fails without running, and does not stay running", { timeout: 30000 }, async t => {
    const r = await rig(t);
    try {
        const id = (await r.op("call_tool", { name: "g__send_message", arguments: { text: "never" } })).error.approval_id, token = await r.token(id);
        refuse(r.h.file("data/archive.db"), "hub_reuse");
        const page = await r.submit(id, { token, action: "accept", f0_0: "ALLOW_ONCE" });
        assert.equal(page.status, 200);
        assert.doesNotMatch(await page.text(), /already have taken effect/);
        const after = await r.op("hub_fetch", { approval_id: id });
        assert.equal(after.error.class, "hub_error", JSON.stringify(after));
        assert.equal(after.error.write_may_have_applied, undefined);
        assert.deepEqual(r.actions(), []);
    } finally { await r.close(); }
});

test("an approved write counts as running for exactly its backend call, however that call ends", async t => {
    const cfg = loadConfig(makeTempHub(t).config), text = { content: [{ type: "text", text: "ok" }] };
    const ask = { content: [], resultType: "input_required", inputRequests: { f: { method: "elicitation/create", params: { message: "Go?" } } } } as unknown as Result;
    for (const [label, answers, reply] of [
        ["finishes", "accept", async () => text], ["asks again", "accept", async () => ask],
        ["fails", "accept", async () => { throw new Error("lost"); }], ["is declined", "decline", async () => text]] as const) {
        let running = 0, during = -1;
        const sup = { name: "g", call: async () => { during = running; await delay(5); return reply(); } };
        const approvals = makeApprovals(cfg, { store: () => ({ id: 1 }) } as never, { uncertain() { }, note() { }, connection: () => "same", writing: () => { running++; return () => { running--; }; } });
        const a = approvals.create(sup as never, "save", "g__save", {}, "write", null, ask, "same");
        await approvals.answer(a.id, { f: { action: answers } });
        assert.deepEqual([during, running], [answers === "accept" ? 1 : 0, 0], label);
    }
});

test("an approval's deadline is for the answer: a call still running past it keeps its ID and its outcome", { timeout: 30000 }, async t => {
    const r = await rig(t, { approvals: { timeout_s: 1 } });
    try {
        const id = (await r.op("call_tool", { name: "g__rename", arguments: { text: "slow" } })).error.approval_id;
        const answered = r.submit(id, { token: await r.token(id), action: "accept", f0_0: "ALLOW_ONCE" });
        answered.catch(() => { });
        await until(() => r.actions().includes("renaming:slow"));
        await delay(1300);
        const running = await r.op("hub_fetch", { approval_id: id });
        assert.equal(running.error.class, "approval_pending", JSON.stringify(running));
        assert.match(running.error.message, /is running/);
        assert.match(await (await r.page(id)).text(), /the call is running/);
        assert.equal((await r.op("call_tool", { name: "g__read_name" })).data, "old");
        assert.match(await (await answered).text(), /Done\./);
        assert.equal((await r.op("hub_fetch", { approval_id: id })).data, "done:slow");
    } finally { await r.close(); }
});

const outdated = /^This approval no longer applies: the configuration or sign-in of g changed after it asked\. No answer to this question was sent, and the call did not run$/;
const change = (r: Awaited<ReturnType<typeof rig>>, account: string) => {
    const cfg = JSON.parse(readFileSync(r.h.config, "utf8"));
    cfg.servers.g.env.ACCOUNT = account;
    writeFileSync(r.h.config, JSON.stringify(cfg));
};

test("an approval ends when its server's configuration changes, and no answer reaches the new one", { timeout: 30000 }, async t => {
    const r = await rig(t);
    try {
        const ask = async (text: string) => { const id = (await r.op("call_tool", { name: "g__send_message", arguments: { text } })).error.approval_id; return { id, form: { token: await r.token(id), action: "accept", f0_0: "ALLOW_ONCE" } }; };
        const waiting = await ask("waiting");
        change(r, "two");
        assert.equal((await r.op("hub_reconnect", { server: "g", reload: true })).ok, true);
        const pending = (await r.op("hub_status")).data.approvals.pending, shown = await (await r.page(waiting.id)).text();
        const refused = await r.submit(waiting.id, waiting.form);
        assert.deepEqual(r.actions(), [], "the answer was not sent to the new configuration");
        assert.deepEqual(pending, [], "the approval had ended before anyone answered it");
        assert.match(shown, /This approval no longer applies\./);
        assert.equal(refused.status, 409);
        assert.match(await refused.text(), /no answer to this question was sent and the call did not run/);
        const fetched = await r.op("hub_fetch", { approval_id: waiting.id });
        assert.equal(fetched.error.class, "approval_stale", JSON.stringify(fetched));
        assert.match(fetched.error.message, outdated);
        assert.equal(fetched.error.hint, "Call g__send_message again. If g still needs approval, the user is asked again");
        assert.equal(fetched.error.write_may_have_applied, undefined);

        // An answer sent while the reload is still replacing the connection waits for it, and is then not sent either.
        const racing = await ask("racing");
        change(r, "three");
        const reload = r.op("hub_reconnect", { server: "g", reload: true });
        await until(async () => (await r.op("hub_status")).data.servers[0].state !== "ready", 5000);
        assert.match(await (await r.submit(racing.id, racing.form)).text(), /This approval no longer applies\./);
        assert.equal((await reload).ok, true);
        assert.deepEqual(r.actions(), [], "nothing ran and the server was told nothing");

        const again = await ask("again");
        assert.match(await (await r.submit(again.id, again.form)).text(), /Done\./);
        assert.deepEqual(r.actions(), ["send_message:again"]);
    } finally { await r.close(); }
});

test("a reconnect, or a reload that changes nothing, keeps a pending approval", { timeout: 30000 }, async t => {
    const r = await rig(t);
    try {
        const id = (await r.op("call_tool", { name: "g__send_message", arguments: { text: "kept" } })).error.approval_id, token = await r.token(id);
        assert.equal((await r.op("hub_reconnect", { server: "g" })).ok, true);
        assert.equal((await r.op("hub_reconnect", { server: "g", reload: true })).ok, true);
        assert.equal((await r.op("hub_status")).data.approvals.pending[0].approval_id, id);
        assert.match(await (await r.submit(id, { token, action: "accept", f0_0: "ALLOW_ONCE" })).text(), /Done\./);
        assert.deepEqual(r.actions(), ["send_message:kept"]);
    } finally { await r.close(); }
});

test("an approval outlives a token refresh but ends at a new sign-in", { timeout: 30000 }, async t => {
    const h = makeTempHub(t), port = await freePort(), op = client(port), origin = "http://127.0.0.1:" + port, options = h.file("issuer.json"), ran: string[] = [];
    writeFileSync(options, "{}");
    const issuer = await fakeOAuth(options);
    t.after(() => issuer.close());
    // A remote server that wants a bearer token, then a person's approval for its one tool.
    const remote = createServer(async (req, res) => {
        let raw = "";
        for await (const part of req) raw += part;
        const json = (status: number, v: unknown, headers = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(v));
        if (req.url!.startsWith("/.well-known/oauth-protected-resource"))
            return void json(200, { resource, authorization_servers: [issuer.origin] });
        if (!/^Bearer ./.test(req.headers.authorization ?? ""))
            return void json(401, {}, { "www-authenticate": "Bearer" });
        if (req.method !== "POST")
            return void res.writeHead(405).end();
        const { id, method, params } = JSON.parse(raw), reply = (result: Dict) => json(200, { jsonrpc: "2.0", id, result });
        if (method === "tools/list")
            return void reply({ resultType: "complete", tools: [{ name: "post", inputSchema: { type: "object" } }] });
        if (!params.requestState)
            return void reply({ resultType: "input_required", requestState: "s", inputRequests: { f: { method: "elicitation/create", params: { message: "Post?" } } } });
        ran.push(params.arguments.text);
        reply({ resultType: "complete", content: [{ type: "text", text: "posted" }] });
    }).listen(0, "127.0.0.1");
    await once(remote, "listening");
    t.after(() => { remote.close(); remote.closeAllConnections(); });
    const resource = "http://127.0.0.1:" + (remote.address() as { port: number }).port + "/mcp";
    writeFileSync(options, JSON.stringify({ resource, expires_in: 2, rotate: true }));
    writeFileSync(h.config, JSON.stringify({ hub: { server: { port }, data_dir: h.data }, servers: { g: { url: resource, transport: "streamable-http", oauth: {} } } }));
    const hub = await serve(loadConfig(h.config));
    const state = async () => (await op("hub_status")).data.servers[0].state;
    const ask = async (text: string) => (await op("call_tool", { name: "g__post", arguments: { text } })).error.approval_id as string;
    const accept = async (id: string) => {
        const html = await (await fetch(origin + "/approve/" + id)).text(), [token, round] = ["token", "round"].map(k => new RegExp('name="' + k + '" value="([^"]+)"').exec(html)?.[1] ?? "") as [string, string];
        return (await fetch(origin + "/approve/" + id, { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token, round, action: "accept" }) })).status;
    };
    try {
        await until(async () => await state() === "auth_required");
        assert.equal((await fetch(origin + "/auth/g")).status, 200);
        await until(async () => await state() === "ready");
        const first = await ask("before the refresh"), refreshes = issuer.counts.refreshes;
        await until(() => issuer.counts.refreshes > refreshes);
        assert.equal(await accept(first), 200);
        assert.deepEqual(ran, ["before the refresh"]);
        const second = await ask("for the first account");
        assert.equal((await fetch(origin + "/auth/g")).status, 200);
        await until(async () => await state() === "ready");
        const after = await op("hub_fetch", { approval_id: second });
        await accept(second);
        assert.deepEqual(ran, ["before the refresh"], "the answer was not sent under the new sign-in");
        assert.equal(after.error.class, "approval_stale", JSON.stringify(after));
        assert.match(after.error.message, outdated);
    } finally { await hub.close(); }
});

// Holds a client's dialog open until the test lets the answer through.
function heldDialog() {
    let release = () => { };
    const open = new Promise<void>(r => { release = r; });
    return { release: () => release(), answer: async () => { await open; return allowOnce(); } };
}

test("a late dialog answer is not used for a question the person never saw there", { timeout: 30000 }, async t => {
    const r = await rig(t), dialog = heldDialog(), c = await formClient(r.origin, dialog.answer);
    try {
        const call = c.call("g__two_step", { text: "twice" });
        await until(() => c.seen.length === 1);
        const id = (await r.op("hub_status")).data.approvals.pending[0].approval_id;
        assert.match(await (await r.submit(id, { token: await r.token(id), action: "accept", f0_0: "ALLOW_ONCE" })).text(), /Second confirmation/);
        dialog.release();
        const told = await call;
        assert.deepEqual(r.actions(), [], "the late answer approved nothing");
        assert.equal(told.error.class, "approval_required", JSON.stringify(told));
        assert.equal(told.error.message, "g has asked a new question about g__two_step since form-client 1 showed the first one, so that answer was not used. The current question is: Second confirmation: two_step");
        assert.equal((told.error as Dict).approval_url, r.origin + "/approve/" + id);
        assert.equal(c.seen.length, 1);
        assert.equal((await r.op("hub_fetch", { approval_id: id })).error.class, "approval_pending");
        assert.match(await (await r.submit(id, { token: await r.token(id), action: "accept", f0_0: "ALLOW_ONCE" })).text(), /Done\./);
        assert.deepEqual(r.actions(), ["two_step:twice"]);
    } finally { await c.close(); await r.close(); }
});

test("a dialog answered after the configuration changed sends nothing and tells the agent to call again", { timeout: 30000 }, async t => {
    const r = await rig(t), dialog = heldDialog(), c = await formClient(r.origin, dialog.answer);
    try {
        const call = c.call("g__send_message", { text: "old account" });
        await until(() => c.seen.length === 1);
        change(r, "two");
        assert.equal((await r.op("hub_reconnect", { server: "g", reload: true })).ok, true);
        dialog.release();
        const told = await call;
        assert.deepEqual(r.actions(), []);
        assert.equal(told.error.class, "approval_stale", JSON.stringify(told));
        assert.match(told.error.message!, outdated);
    } finally { await c.close(); await r.close(); }
});

test("an answer names the question it was given to", async t => {
    const cfg = loadConfig(makeTempHub(t).config), form = (message: string) => ({ content: [], resultType: "input_required", inputRequests: { f: { method: "elicitation/create", params: { message } } } }) as unknown as Result;
    let sent = 0;
    const sup = { name: "g", call: async () => { sent++; return form("Second?"); } }, yes = { f: { action: "accept" } };
    const approvals = makeApprovals(cfg, {} as never, { uncertain() { }, note() { }, connection: () => "same", writing: () => () => { } });
    const { id } = approvals.create(sup as never, "save", "g__save", {}, "write", null, form("First?"), "same");
    assert.equal((await approvals.answer(id, yes, "page", 1)).round, 2);
    await assert.rejects(approvals.answer(id, yes, "form-client 1", 1), /g has asked a new question since; answer the current one/);
    assert.equal(sent, 1);
    assert.equal(approvals.get(id)!.state, "pending");
});

test("the page's answer is used only for the question the page showed", { timeout: 30000 }, async t => {
    const r = await rig(t), accept = { action: "accept", f0_0: "ALLOW_ONCE" };
    try {
        const id = (await r.op("call_tool", { name: "g__two_step", arguments: { text: "twice" } })).error.approval_id;
        assert.match(await (await r.submit(id, { token: await r.token(id), ...accept })).text(), /Second confirmation/);
        const token = await r.token(id);
        for (const [round, reason] of [["1", "g has asked a new question since; answer the current one"], ["3", "g has asked a new question since; answer the current one"],
            [undefined, "This form is incomplete; answer the question below"], ["", "This form is incomplete; answer the question below"], ["two", "This form is incomplete; answer the question below"]] as const) {
            const refused = await r.submit(id, { token, round, ...accept }), html = await refused.text();
            assert.deepEqual(r.actions(), [], "round " + round + ": nothing reached the backend");
            assert.equal(refused.status, 400, "round " + round);
            assert.ok(html.includes('<p class="error">' + reason + "</p>"), html);
            assert.match(html, /Second confirmation/, "the current question is shown again");
        }
        assert.equal((await r.op("hub_fetch", { approval_id: id })).error.class, "approval_pending");
        assert.match(await (await r.submit(id, { token, ...accept })).text(), /Done\./);
        assert.deepEqual(r.actions(), ["two_step:twice"]);
    } finally { await r.close(); }
});

test("an old page's answer still arriving when the server asks again is not used for the new question", { timeout: 30000 }, async t => {
    const r = await rig(t), accept = { action: "accept", f0_0: "ALLOW_ONCE" };
    try {
        const id = (await r.op("call_tool", { name: "g__two_step", arguments: { text: "slow" } })).error.approval_id;
        const token = await r.token(id), body = r.encode({ token, ...accept });
        // The same page is open twice. One submission starts and stalls after its headers; the other goes through first.
        const slow = request(r.origin + "/approve/" + id, { method: "POST", headers: { origin: r.origin, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", "content-length": body.length } });
        const status = new Promise<number>((resolve, reject) => { slow.once("error", reject); slow.once("response", res => { res.resume(); resolve(res.statusCode!); }); });
        slow.write(body.slice(0, 10));
        await delay(250);
        assert.match(await (await r.submit(id, { token, ...accept })).text(), /Second confirmation/);
        slow.end(body.slice(10));
        const answered = await status;
        assert.deepEqual(r.actions(), [], "the first question's answer did not approve the second");
        assert.ok([400, 403].includes(answered), "status " + answered);
        assert.equal((await r.op("hub_fetch", { approval_id: id })).error.class, "approval_pending");
    } finally { await r.close(); }
});

test("when the page finishes a call while a dialog is still open, that client gets the outcome", { timeout: 30000 }, async t => {
    const r = await rig(t), dialog = heldDialog(), c = await formClient(r.origin, dialog.answer);
    try {
        const call = c.call("g__send_message", { text: "page first" }, { output_file: "first.txt" });
        await until(() => c.seen.length === 1);
        const id = (await r.op("hub_status")).data.approvals.pending[0].approval_id;
        assert.match(await (await r.submit(id, { token: await r.token(id), action: "accept", f0_0: "ALLOW_ONCE" })).text(), /Done\./);
        dialog.release();
        const told = await call;
        assert.equal(told.ok, true, JSON.stringify(told));
        assert.equal(told.data, "done:page first");
        assert.equal(told.file?.path, r.h.file("data/output/first.txt"));
        assert.deepEqual(r.actions(), ["send_message:page first"]);
    } finally { await c.close(); await r.close(); }
});

test("an approved call writes its output file, on the page and in the client's dialog", { timeout: 30000 }, async t => {
    const r = await rig(t), c = await formClient(r.origin, allowOnce);
    const file = (name: string) => r.h.file("data/output/" + name);
    try {
        for (const format of ["auto", "original"]) {
            const name = format + ".txt", id = (await r.op("call_tool", { name: "g__send_message", arguments: { text: format }, output_file: name, format })).error.approval_id;
            const shown = await (await r.page(id)).text();
            assert.equal(existsSync(file(name)), false);
            const page = await (await r.submit(id, { token: await r.token(id), action: "accept", f0_0: "ALLOW_ONCE" })).text();
            assert.ok(existsSync(file(name)), "the file is written once the call has been approved");
            assert.ok(shown.includes("If the call succeeds, Starlock also writes its result to " + file(name)));
            const text = readFileSync(file(name), "utf8");
            if (format === "original") assert.deepEqual(JSON.parse(text).content, [{ type: "text", text: "done:original" }]);
            else assert.equal(text, "done:auto");
            assert.ok(page.includes(" and written to " + file(name)), page);
            const fetched = await r.op("hub_fetch", { approval_id: id });
            assert.equal(fetched.data, "done:" + format);
            const direct = await c.call("g__send_message", { text: format }, { output_file: "dialog-" + name, format });
            assert.equal(direct.mode, "file", JSON.stringify(direct));
            assert.deepEqual(direct.file, { ...fetched.file, path: file("dialog-" + name) }, "the page and the dialog report a file alike");
            assert.deepEqual(fetched.file, { path: file(name), bytes: Buffer.byteLength(text), items: fetched.file.items });
            assert.equal(readFileSync(file("dialog-" + name), "utf8"), text);
        }
    } finally { await c.close(); await r.close(); }
});

test("an approved write whose file cannot be written reports that it may have applied, and keeps its result", { timeout: 30000 }, async t => {
    const r = await rig(t);
    // The destination was free when the call was checked and is taken by the time the result arrives.
    const take = (name: string) => mkdirSync(r.h.file("data/output/" + name));
    const c = await formClient(r.origin, () => { take("dialog.txt"); return allowOnce(); });
    try {
        const id = (await r.op("call_tool", { name: "g__send_message", arguments: { text: "page" }, output_file: "page.txt" })).error.approval_id, token = await r.token(id);
        take("page.txt");
        assert.match(await (await r.submit(id, { token, action: "accept", f0_0: "ALLOW_ONCE" })).text(), /Could not write output file.*It may already have taken effect/s);
        const page = await r.op("hub_fetch", { approval_id: id }), dialog = await c.call("g__send_message", { text: "dialog" }, { output_file: "dialog.txt" });
        for (const [reply, text] of [[page, "page"], [dialog, "dialog"]] as const) {
            assert.equal(reply.ok, false, JSON.stringify(reply));
            assert.equal(reply.error.class, "hub_error");
            assert.equal(reply.error.message, "Could not write output file; response stored as entry " + reply.entry_id);
            assert.equal((reply.error as Dict).write_may_have_applied, true);
            assert.equal((reply.error as Dict).hint, "Use hub_fetch with entry_id " + reply.entry_id + " for the stored response");
            assert.equal((await r.op("hub_fetch", { entry_id: reply.entry_id })).data, "done:" + text);
        }
        assert.deepEqual(r.actions(), ["send_message:page", "send_message:dialog"]);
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
