import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "../../src/config/index.ts";
import { serve } from "../../src/main.ts";
import { freePort, makeTempHub } from "../helpers/temp-hub.ts";
import { fixturePath, runHttpFake } from "../helpers/live-backend.ts";
import { fakeOAuth } from "../fixtures/fake-oauth.ts";
import type { Dict } from "../../src/contracts/index.ts";
async function op(port: number, name: string, args: Dict = {}) {
    const res = await fetch("http://127.0.0.1:" + port + "/mcp", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args } }) });
    return (await res.json()).result.structuredContent;
}
async function until(check: () => boolean | Promise<boolean>) {
    const end = Date.now() + 12000;
    while (!await check()) {
        if (Date.now() > end)
            throw Error("Expected state not reached");
        await delay(25);
    }
}
const tool = (name: string, extra: Dict = {}) => ({ name, inputSchema: { type: "object" }, ...extra });
test("first live registration wins before discovery; conflicts are visible", async (t) => {
    const h = makeTempHub(t), port = await freePort(), servers: Dict = {};
    // The first configured backend is disabled until the other one is known ready.
    for (const name of ["later", "first"]) {
        const file = h.file(name + ".json");
        writeFileSync(file, JSON.stringify({ tools: [tool("identify", { respond: { text: name } })] }));
        servers[name] = { command: process.execPath, args: [fixturePath("fake-mcp-stdio")], prefix: false, disabled: name === "later", env: { FAKE_SCENARIO: file } };
    }
    const write = () => writeFileSync(h.config, JSON.stringify({ hub: { data_dir: h.data, server: { port } }, servers }));
    write();
    let hub = await serve(loadConfig(h.config));
    try {
        await until(async () => (await op(port, "hub_status")).data.servers[1].state === "ready");
        (servers.later as Dict).disabled = false;
        write();
        assert.equal((await op(port, "hub_reconnect", { server: "later", reload: true })).ok, true);
        assert.equal((await op(port, "call_tool", { name: "identify" })).data, "first");
        const status = (await op(port, "hub_status", { server: "later", verbose: true })).data.servers[0];
        assert.deepEqual(status.name_conflicts, [{ name: "identify", owner: "first" }]);
        assert.equal(status.tools, 0);
        await hub.close();
        hub = await serve(loadConfig(h.config));
        await until(async () => (await op(port, "hub_status")).data.servers.every((s: {
            state: string;
        }) => s.state === "ready"));
        assert.equal((await op(port, "call_tool", { name: "identify" })).data, "first");
        writeFileSync(h.file("first.json"), JSON.stringify({ tools: [] }));
        await op(port, "hub_reconnect", { server: "first" });
        await op(port, "hub_reconnect", { server: "later" });
        assert.equal((await op(port, "call_tool", { name: "identify" })).data, "later");
    }
    finally {
        await hub.close();
    }
});
test("recover a dropped read without aborting another call; replace an expired HTTP session", async (t) => {
    const h = makeTempHub(t), port = await freePort(), file = h.file("remote.json"), journal = h.file("journal");
    writeFileSync(file, JSON.stringify({ expire_session_once_on_tool: "session", tools: [tool("save", { delay_ms: 800 }), tool("read", { annotations: { readOnlyHint: true }, fail: { kind: "reset" } }), tool("session", { annotations: { readOnlyHint: true }, respond: { text: "fresh session" } })] }));
    const remote = await runHttpFake(t, { ...h.env, FAKE_SCENARIO: file, FAKE_JOURNAL: journal });
    writeFileSync(h.config, JSON.stringify({ hub: { data_dir: h.data, server: { port } }, servers: { r: { url: remote + "/mcp", transport: "streamable-http" } } }));
    const hub = await serve(loadConfig(h.config));
    const events = () => readFileSync(journal, "utf8").trim().split("\n").map(l => JSON.parse(l));
    const call = (n: string) => op(port, "call_tool", { name: "r__" + n, fresh: true });
    try {
        await until(async () => (await op(port, "hub_status")).data.servers[0].state === "ready");
        const write = call("save");
        await until(() => events().some(r => r.params?.name === "save"));
        const [saved] = await Promise.all([write, call("read")]);
        assert.equal(saved.ok, true, JSON.stringify(saved));
        assert.equal(events().filter(e => e.method === "initialize").length, 1);
        const recovered = await call("session");
        assert.equal(recovered.ok, true, JSON.stringify(recovered));
        assert.equal(recovered.data, "fresh session");
        assert.equal(events().filter(r => r.params?.name === "session").length, 2);
        assert.ok(events().filter(e => e.method === "initialize").length >= 2);
    }
    finally {
        await hub.close();
    }
});
test("permanent refresh errors request sign-in and invalid dynamic clients are replaced", async (t) => {
    const h = makeTempHub(t), port = await freePort(), file = h.file("remote.json"), opts = h.file("issuer.json");
    writeFileSync(opts, "{}");
    const issuer = await fakeOAuth(opts);
    t.after(() => issuer.close());
    writeFileSync(file, JSON.stringify({ tools: [tool("lookup")], auth: { require_bearer: true, issuer: issuer.origin } }));
    const remote = await runHttpFake(t, { ...h.env, FAKE_SCENARIO: file });
    const set = (extra: Dict) => writeFileSync(opts, JSON.stringify({ resource: remote + "/mcp", expires_in: 2, ...extra }));
    set({});
    writeFileSync(h.config, JSON.stringify({ hub: { server: { port }, data_dir: h.data }, servers: { r: { url: remote + "/mcp", transport: "streamable-http", oauth: {} } } }));
    const hub = await serve(loadConfig(h.config));
    const url = "http://127.0.0.1:" + port + "/auth/r";
    const status = async () => (await op(port, "hub_status")).data.servers[0];
    try {
        await until(async () => (await status()).state === "auth_required");
        assert.equal((await fetch(url)).status, 200);
        await until(async () => (await status()).state === "ready");
        set({ error: "invalid_grant" });
        await until(() => issuer.counts.refreshes > 0);
        await until(async () => (await status()).state === "auth_required");
        assert.equal((await status()).auth_url, url);
        set({ error: "invalid_client" });
        assert.notEqual((await fetch(url)).status, 200);
        set({});
        assert.equal((await fetch(url)).status, 200);
        assert.equal(issuer.counts.registrations, 2);
    }
    finally {
        await hub.close();
    }
});
test("a refresh reply that leaves out the refresh token keeps the old one, so refreshing continues", async (t) => {
    const h = makeTempHub(t), port = await freePort(), file = h.file("remote.json"), opts = h.file("issuer.json");
    writeFileSync(opts, "{}");
    const issuer = await fakeOAuth(opts);
    t.after(() => issuer.close());
    writeFileSync(file, JSON.stringify({ tools: [tool("lookup")], auth: { require_bearer: true, issuer: issuer.origin } }));
    const remote = await runHttpFake(t, { ...h.env, FAKE_SCENARIO: file });
    writeFileSync(opts, JSON.stringify({ resource: remote + "/mcp", expires_in: 2, omit_refresh: true }));
    writeFileSync(h.config, JSON.stringify({ hub: { server: { port }, data_dir: h.data }, servers: { r: { url: remote + "/mcp", transport: "streamable-http", oauth: {} } } }));
    const hub = await serve(loadConfig(h.config));
    const status = async () => (await op(port, "hub_status")).data.servers[0];
    try {
        await until(async () => (await status()).state === "auth_required");
        assert.equal((await fetch("http://127.0.0.1:" + port + "/auth/r")).status, 200);
        await until(async () => (await status()).state === "ready");
        await until(() => issuer.counts.refreshes >= 3);
        assert.equal((await status()).state, "ready");
        assert.equal((await op(port, "call_tool", { name: "r__lookup" })).ok, true);
    }
    finally {
        await hub.close();
    }
});
test("a delayed 401 for a replaced token does not disable the newly signed-in connection", async (t) => {
    const h = makeTempHub(t), port = await freePort(), file = h.file("remote.json"), opts = h.file("issuer.json"), journal = h.file("requests.jsonl");
    writeFileSync(opts, "{}");
    const issuer = await fakeOAuth(opts);
    t.after(() => issuer.close());
    writeFileSync(file, JSON.stringify({ tools: [tool("lookup",{annotations:{readOnlyHint:true}}), tool("old", { annotations:{readOnlyHint:true}, delay_ms: 600, fail: { kind: "http", status: 401 } })], auth: { require_bearer: true, issuer: issuer.origin } }));
    const remote = await runHttpFake(t, { ...h.env, FAKE_SCENARIO: file, FAKE_JOURNAL: journal });
    writeFileSync(opts, JSON.stringify({ resource: remote + "/mcp" }));
    writeFileSync(h.config, JSON.stringify({ hub: { server: { port }, data_dir: h.data }, servers: { r: { url: remote + "/mcp", transport: "streamable-http", oauth: {} } } }));
    const hub = await serve(loadConfig(h.config)), url = "http://127.0.0.1:" + port + "/auth/r";
    const status = async () => (await op(port, "hub_status")).data.servers[0];
    try {
        await until(async () => (await status()).state === "auth_required");
        assert.equal((await fetch(url)).status, 200);
        await until(async () => (await status()).state === "ready");
        const old = op(port, "call_tool", { name: "r__old" });
        const scoped = () => op(port, "call_tool", {name:"r__lookup",scope:"login"});
        const previous = await scoped();
        assert.equal((await scoped()).entry_id, previous.entry_id);
        await until(() => readFileSync(journal, "utf8").includes('"name":"old"'));
        assert.equal((await fetch(url)).status, 200);
        assert.equal((await old).error.class, "auth_required");
        assert.equal((await status()).state, "ready");
        assert.equal((await status()).failing, false);
        const current = await scoped();
        assert.equal(current.ok, true);
        assert.notEqual(current.entry_id, previous.entry_id);
        assert.equal(current.reused, undefined);
        assert.equal((await op(port, "call_tool", { name: "r__lookup" })).ok, true);
    }
    finally {
        await hub.close();
    }
});
test("a crashed stdio leader leaves no grandchild; stderr is redacted and counters survive restart", { timeout: 30000 }, async (t) => {
    const h = makeTempHub(t), port = await freePort(), file = h.file("scenario.json"), journal = h.file("children"), secret = "local-backend-fixture-secret";
    const scenario = { tools: [tool("stop", { fail: { kind: "crash" } })], grandchild: { ignore_sigterm: true, detached: process.platform === "win32" }, stderr: { lines_per_s: 20, text: "startup " + secret + " at test@example.com", ansi: true } };
    writeFileSync(file, JSON.stringify(scenario));
    writeFileSync(h.file(".env"), "FIXTURE_SECRET=" + secret);
    writeFileSync(h.config, JSON.stringify({ hub: { server: { port }, data_dir: h.data, lifecycle: { shutdown_deadline_s: 2, close_timeout_s: 30 } },
        servers: { child: { command: process.execPath, args: [fixturePath("fake-mcp-stdio")], env: { FAKE_SCENARIO: file, FAKE_JOURNAL: journal, VALUE: "$FIXTURE_SECRET" } } } }));
    let hub = await serve(loadConfig(h.config)), pid: number | undefined;
    const alive = (id: number) => { try {
        process.kill(id, 0);
        return true;
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ESRCH")
            return false;
        throw e;
    } };
    try {
        await until(async () => (await op(port, "hub_status")).data.servers[0].state === "ready");
        pid = readFileSync(journal, "utf8").trim().split("\n").map(l => JSON.parse(l)).find(r => r.event === "grandchild").pid;
        assert.ok(pid && pid !== process.pid && alive(pid));
        const childLog = h.file("data/logs/servers/child.log");
        await until(() => existsSync(childLog) && readFileSync(childLog, "utf8").includes("startup"));
        const logged = readFileSync(childLog, "utf8");
        assert.match(logged, /\[redacted\]/);
        assert.doesNotMatch(logged, /fixture-secret|test@example.com|\x1b/);
        const lost = await op(port, "call_tool", { name: "child__stop" });
        assert.equal(lost.error.write_may_have_applied, true);
        await until(() => !alive(pid!));
        const children = () => readFileSync(journal,"utf8").trim().split("\n").map(l => JSON.parse(l)).filter(r => r.event === "grandchild");
        await until(() => children().length === 2);
        pid = children()[1].pid as number;
        assert.ok(alive(pid));
        await hub.close();
        await until(() => !alive(pid!));
        pid = undefined;
        writeFileSync(file, JSON.stringify({ tools: scenario.tools }));
        hub = await serve(loadConfig(h.config));
        const stats = (await op(port, "hub_status", { verbose: true })).data.stats;
        assert.equal(stats.since_start.totals.calls, 0);
        assert.equal(stats.last_24h.totals.calls, 1);
        assert.equal(stats.all_time.totals.calls, 1);
        assert.equal(stats.all_time.tools[0].tool, "child__stop");
    }
    finally {
        await hub.close();
        if (pid && alive(pid))
            process.kill(pid, "SIGKILL");
    }
});
