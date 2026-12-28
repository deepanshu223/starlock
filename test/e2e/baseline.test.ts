import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { makeTempHub, freePort } from "../helpers/temp-hub.ts";
import { fixturePath, runHttpFake } from "../helpers/live-backend.ts";
import { fakeOAuth } from "../fixtures/fake-oauth.ts";
import { serve } from "../../src/main.ts";
import { loadConfig } from "../../src/config/index.ts";
import type { Dict } from "../../src/contracts/index.ts";
async function until(fn: () => Promise<boolean>) {
    const end = Date.now() + 10000;
    while (!await fn()) {
        if (Date.now() >= end)
            throw new Error("Connection did not reach the expected state");
        await delay(40);
    }
}
function caller(client: Client) {
    return async (name: string, args: Dict = {}) => {
        const result = await client.callTool({ name, arguments: args });
        const env = result.structuredContent as Dict;
        assert.ok(env);
        assert.equal(result.isError, !env.ok);
        return env;
    };
}
test("reloading one stdio backend picks up .env changes while a legacy SSE connection stays up", {timeout:30000}, async t => {
    const tmp = makeTempHub(t), port = await freePort();
    const first = tmp.file("first.json"), second = tmp.file("second.json");
    const scenario = (name:string) => JSON.stringify({tools:[{name,inputSchema:{type:"object"}}]});
    writeFileSync(first,scenario("before"));writeFileSync(second,scenario("after"));
    const remoteJournal = tmp.file("remote-journal.jsonl");
    const remote = await runHttpFake(t,{...tmp.env,FAKE_SCENARIO:first,FAKE_JOURNAL:remoteJournal});
    const dotenv = tmp.file(".env");
    writeFileSync(dotenv,"SCENARIO="+first);
    writeFileSync(tmp.config,JSON.stringify({hub:{server:{port},data_dir:tmp.data},servers:{
        local:{command:process.execPath,args:[fixturePath("fake-mcp-stdio")],env:{FAKE_SCENARIO:"$SCENARIO"}},
        legacy:{url:remote+"/sse",transport:"sse"}
    }}));
    const hub=await serve(loadConfig(tmp.config)),client=new Client({name:"reload-check",version:"1"});
    try {
        await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:"+port+"/mcp")));
        const call=caller(client);
        await until(async()=> {
            const data=(await call("hub_status")).data as {servers:Dict[]};
            return data.servers.every(s=>s.state==="ready");
        });
        assert.equal((await call("call_tool",{name:"local__before"})).ok,true);
        writeFileSync(dotenv,"SCENARIO="+second);
        const reload=await call("hub_reconnect",{server:"local",reload:true});
        assert.equal(reload.ok,true,JSON.stringify(reload));
        assert.equal((await call("call_tool",{name:"local__after"})).ok,true);
        assert.equal((await call("call_tool",{name:"local__before"})).ok,false);
        assert.equal((await call("call_tool",{name:"legacy__before"})).ok,true);
        const requests=readFileSync(remoteJournal,"utf8").trim().split("\n").map(line=>JSON.parse(line));
        assert.equal(requests.filter(r=>r.method==="initialize").length,1);
    } finally { await client.close();await hub.close(); }
});
test("real SDK client → hub → SDK example server; archive and client survive hub restart", { timeout: 30000 }, async (t) => {
    const tmp = makeTempHub(t), port = await freePort();
    const publicExample = fileURLToPath(new URL("../../node_modules/@modelcontextprotocol/sdk/dist/esm/examples/server/mcpServerOutputSchema.js", import.meta.url));
    writeFileSync(tmp.config, JSON.stringify({ hub: { server: { port }, data_dir: tmp.data }, servers: { sample: { command: process.execPath, args: [publicExample], labels: { read: ["get_weather"] } } } }));
    const origin = "http://127.0.0.1:" + port, client = new Client({ name: "example-client", version: "1" });
    let hub = await serve(loadConfig(tmp.config));
    try {
        assert.equal((await fetch(origin + "/health")).status, 200);
        const cross = await fetch(origin + "/mcp", { method: "POST", headers: { Origin: "https://other.example.com", "Content-Type": "application/json" }, body: "{}" });
        assert.equal(cross.status, 403);
        await client.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp")));
        assert.equal((await client.listTools()).tools.length, 8);
        const call = caller(client);
        await until(async () => JSON.stringify((await call("hub_find_tools", { query: "weather" })).data).includes('"available":true'));
        const params = { name: "sample__get_weather", arguments: { city: "Lisbon", country: "PT" }, scope: "example-run" };
        const live = await call("call_tool", params);
        assert.equal(live.ok, true, JSON.stringify(live));
        assert.equal(typeof (live.data as Dict).humidity, "number");
        const again = await call("call_tool", params);
        assert.equal(again.entry_id, live.entry_id);
        assert.ok(again.reused);
        const stored = await call("hub_search", { scope: "example-run", query: "humidity" });
        assert.equal((stored.data as {
            results: Dict[];
        }).results[0]?.entry_id, live.entry_id);
        const bad = await call("call_tool", { name: params.name, arguments: { city: "Lisbon" } });
        assert.equal((bad.error as Dict).class, "invalid_arguments");
        await hub.close();
        hub = await serve(loadConfig(tmp.config));
        const fetched = await call("hub_fetch", { entry_id: live.entry_id, view: "raw" });
        assert.deepEqual(fetched.data, live.data);
        const file = await call("call_tool", { ...params, output_file: "result.json" });
        assert.equal(file.mode, "file", JSON.stringify(file));
        assert.deepEqual(JSON.parse(readFileSync((file.file as {
            path: string;
        }).path, "utf8")), live.data);
    }
    finally {
        await client.close();
        await hub.close();
    }
});
test("hub returns a summary, pages the original and never reuses an unlabelled write", { timeout: 30000 }, async (t) => {
    const tmp = makeTempHub(t), port = await freePort(), scenario = tmp.file("backend.json"), journal = tmp.file("requests.jsonl");
    const shape = JSON.parse(readFileSync(new URL("../fixtures/shaping/tracker-search.json", import.meta.url), "utf8"));
    writeFileSync(scenario, JSON.stringify({ tools: [{ name: "lookup", inputSchema: { type: "object" }, annotations: { readOnlyHint: true }, respond: { structured: shape } }, { name: "save", inputSchema: { type: "object" } }] }));
    writeFileSync(tmp.config, JSON.stringify({ hub: { server: { port }, data_dir: tmp.data }, servers: { tracker: { command: process.execPath, args: [fixturePath("fake-mcp-stdio")], env: { FAKE_SCENARIO: scenario, FAKE_JOURNAL: journal } } } }));
    const hub = await serve(loadConfig(tmp.config)), client = new Client({ name: "caller", version: "1" });
    try {
        await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + port + "/mcp")));
        const call = caller(client);
        await until(async () => JSON.stringify((await call("list_tools", { prefix: "tracker__" })).data).includes('"available":true'));
        const view = await call("call_tool", { name: "tracker__lookup", scope: "run-A" });
        assert.equal(view.mode, "summary", JSON.stringify(view));
        assert.equal((view.next as Dict).cursor, shape.nextPageToken);
        const rows: unknown[] = [];
        let offset: number | undefined = 0;
        do {
            const page = await call("hub_fetch", { entry_id: view.entry_id, view: "raw", offset, max_bytes: 1200 });
            assert.equal(page.ok, true, JSON.stringify(page));
            rows.push(...(page.data as {
                issues: unknown[];
            }).issues);
            offset = (page.next as {
                offset?: number;
            })?.offset;
        } while (offset !== undefined);
        assert.deepEqual(rows, shape.issues);
        for (let i = 0; i < 2; i++)
            assert.equal((await call("call_tool", { name: "tracker__save", scope: "run-A" })).ok, true);
        assert.equal(readFileSync(journal, "utf8").split("\n").filter(l => l.includes('"method":"tools/call"') && l.includes('"name":"save"')).length, 2);
        const denied = await call("call_tool", { name: "tracker__save", output_file: "../outside.json" });
        assert.equal(denied.ok, false);
        const crash = JSON.parse(readFileSync(scenario, "utf8"));
        crash.tools[1].fail = { kind: "crash" };
        writeFileSync(scenario, JSON.stringify(crash));
        const lost = await call("call_tool", { name: "tracker__save" });
        assert.equal(lost.ok, false);
        assert.equal((lost.error as Dict).write_may_have_applied, true);
        assert.equal(readFileSync(journal, "utf8").split("\n").filter(l => l.includes('"method":"tools/call"') && l.includes('"name":"save"')).length, 3);
        await until(async () => JSON.stringify((await call("hub_status")).data).includes('"state":"ready"'));
        assert.equal((await call("call_tool", { name: "tracker__lookup", fresh: true })).ok, true);
    }
    finally {
        await client.close();
        await hub.close();
    }
});
test("hub-owned OAuth signs in on loopback, reconnects, and persists encrypted tokens", { timeout: 30000 }, async (t) => {
    const tmp = makeTempHub(t), port = await freePort(), source = tmp.file("issuer.json"), scenario = tmp.file("remote.json");
    writeFileSync(source, "{}");
    const issuer = await fakeOAuth(source);
    t.after(() => issuer.close());
    writeFileSync(scenario, JSON.stringify({ tools: [{ name: "lookup", inputSchema: { type: "object" } }], auth: { require_bearer: true, issuer: issuer.origin } }));
    const remote = await runHttpFake(t, { ...tmp.env, FAKE_SCENARIO: scenario });
    writeFileSync(source, JSON.stringify({ resource: remote + "/mcp", expires_in: 4, rotate: true }));
    writeFileSync(tmp.config, JSON.stringify({ hub: { server: { port }, data_dir: tmp.data }, servers: { remote: { url: remote + "/mcp", transport: "streamable-http", oauth: {} } } }));
    const origin = "http://127.0.0.1:" + port, client = new Client({ name: "caller", version: "1" });
    let hub = await serve(loadConfig(tmp.config));
    try {
        await client.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp")));
        const call = caller(client);
        await until(async () => JSON.stringify((await call("hub_status")).data).includes('"state":"auth_required"'));
        async function hop(label: string, url: string, expect: number) {
            let res: Response;
            try {
                res = await fetch(url, { redirect: "manual" });
            }
            catch (e) {
                throw new Error("Failed at " + label, { cause: e });
            }
            assert.equal(res.status, expect, label + ": " + (expect === 302 ? "redirect expected" : await res.clone().text()));
            return res;
        }
        const first = await hop("hub sign-in", origin + "/auth/remote", 302);
        const second = await hop("issuer authorization", first.headers.get("location")!, 302);
        const login = await hop("hub callback", second.headers.get("location")!, 200);
        assert.match(await login.text(), /Signed in to remote/);
        await until(async () => JSON.stringify((await call("hub_status")).data).includes('"state":"ready"'));
        const result = await call("call_tool", { name: "remote__lookup", arguments: { id: 2 } });
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.deepEqual(result.data, { id: 2 });
        assert.equal(issuer.counts.tokens - issuer.counts.refreshes, 1);
        assert.equal(issuer.counts.registrations, 1);
        const tokenDb = readFileSync(join(tmp.data, "tokens.db")), secrets = issuer.issuedTokens();
        assert.ok(tokenDb.length && secrets.length >= 2);
        for (const secret of secrets)
            assert.equal(tokenDb.includes(Buffer.from(secret)), false);
        await hub.close();
        hub = await serve(loadConfig(tmp.config));
        await until(async () => {
            try {
                return JSON.stringify((await call("hub_status")).data).includes('"state":"ready"');
            }
            catch (e) {
                throw new Error("First status request after restart failed", { cause: e });
            }
        });
        await until(async () => issuer.counts.refreshes > 0);
        assert.equal((await call("call_tool", { name: "remote__lookup" })).ok, true);
        assert.equal(issuer.counts.registrations, 1);
        assert.equal(issuer.counts.tokens - issuer.counts.refreshes, 1);
    }
    finally {
        await client.close();
        await hub.close();
    }
});
