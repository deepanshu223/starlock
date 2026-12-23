import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { makeTempHub, freePort } from "../helpers/temp-hub.ts";
import { fixturePath, runHttpFake } from "../helpers/live-backend.ts";
import { loadConfig } from "../../src/config/index.ts";
import { serve } from "../../src/main.ts";
import type { Dict } from "../../src/contracts/index.ts";

function client(port: number) {
    return async (name: string, args: Dict = {}) => {
        const r = await fetch("http://127.0.0.1:" + port + "/mcp", { method: "POST", headers: {"content-type":"application/json"},
            body: JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}}) });
        return (await r.json()).result.structuredContent;
    };
}
async function until(check: () => Promise<boolean> | boolean) {
    const end = Date.now() + 15000;
    while (!await check()) { if (Date.now() > end) assert.fail("Condition did not become true"); await delay(30); }
}
const tool = (name: string, extra: Dict = {}) => ({name,inputSchema:{type:"object"},annotations:{readOnlyHint:true},...extra});
const ready = (op: ReturnType<typeof client>) => until(async () => (await op("hub_status")).data.servers.every((s: Dict) => s.state === "ready"));

test("SDK results and exact numeric text survive call, file, and archive reopen; legacy rows remain payload-only", async t => {
    const h = makeTempHub(t), port = await freePort(), op = client(port);
    const db = new DatabaseSync(h.file("data/archive.db"));
    db.exec("CREATE TABLE hub_entries (id INTEGER PRIMARY KEY AUTOINCREMENT,key TEXT,server TEXT,tool TEXT,label TEXT,scope TEXT,raw TEXT,format TEXT,created_at TEXT,expires_at TEXT,size_bytes INTEGER)");
    db.prepare("INSERT INTO hub_entries VALUES(17,'old','x','x__old','read',null,'old payload','text',?,?,11)").run(new Date().toISOString(), "9999-01-01");
    db.close();
    const exact = ' { "id":1234567890123456789, "rate":1.2300e+02 } ';
    const content = [{ type:"text",text:"nonredundant note" }, {type:"resource_link",name:"guide",uri:"https://example.org/guide"}];
    const fixtures = {exact:{text:exact}, mixed:{content,structured:{count:1}}, simple:{text:' { "id": 42, "rate":1.2300e+02 } '}};
    writeFileSync(h.file("tools"), JSON.stringify({tools:Object.entries(fixtures).map(([name,respond]) => tool(name,{respond}))}));
    writeFileSync(h.config,JSON.stringify({hub:{server:{port},data_dir:h.data},servers:{x:{command:process.execPath,args:[fixturePath("fake-mcp-stdio")],env:{FAKE_SCENARIO:h.file("tools")}}}}));
    let hub = await serve(loadConfig(h.config));
    const call = (n: string, extra: Dict = {}) => op("call_tool",{name:"x__"+n,scope:"archive",...extra});
    try {
        await ready(op);
        const m = await call("mixed"), e = await call("exact"), simple = await call("simple");
        assert.deepEqual(m.data,{content,structuredContent:{count:1}});
        assert.equal(e.data,exact); assert.deepEqual(simple.data,{id:42,rate:123}); assert.ok(e.entry_id > 17);
        assert.deepEqual((await call("mixed",{format:"original"})).data,m.data);
        await hub.close(); hub = await serve(loadConfig(h.config));
        for (const [name,entry] of [["exact",e],["mixed",m],["simple",simple]] as const) {
            const raw = await op("hub_fetch",{entry_id:entry.entry_id,view:"raw"});
            assert.deepEqual(raw.data,entry.data);
            const original = await op("hub_fetch",{entry_id:entry.entry_id,view:"original"});
            let offset: number | undefined = 0, assembled = "";
            do {
                const page = await op("hub_fetch",{entry_id:entry.entry_id,view:"original",max_bytes:30,offset});
                assert.equal(page.ok,true);
                assembled += page.data; offset = page.next?.offset;
            } while (offset !== undefined);
            assert.deepEqual(JSON.parse(assembled),original.data);
            const file = await call(name,{output_file:name+".txt"});
            const text = readFileSync(file.file.path,"utf8");
            if (name === "mixed") { assert.deepEqual(JSON.parse(text),m.data); assert.deepEqual(original.data,m.data); }
            else { assert.equal(text,fixtures[name].text); assert.equal(original.data.content[0].text,text); }
            const full = await call(name,{format:"original",output_file:name+".json"});
            assert.deepEqual(JSON.parse(readFileSync(full.file.path,"utf8")),original.data);
        }
        assert.equal((await op("hub_fetch",{entry_id:17})).data,"old payload");
        assert.equal((await op("hub_fetch",{entry_id:17,view:"original"})).error.class,"not_found");
        assert.equal((await op("hub_search",{query:"nonredundant",scope:"archive"})).data.results[0].entry_id,m.entry_id);
    } finally { await hub.close(); }
});

test("ordinary reads respect writes, late reads, live reload and offline credential replacement without erasing history", async t => {
    const h = makeTempHub(t), port = await freePort(), op = client(port);
    const journal = h.file("events"), dotenv = h.file(".env"), note = h.file("note");
    const backend = {command:process.execPath,args:[fileURLToPath(new URL("../fixtures/notebook.mjs",import.meta.url))],env:{JOURNAL:journal,NOTE:note,CREDENTIAL:"$ACCOUNT"}};
    writeFileSync(dotenv,"ACCOUNT=fixture-secret-one"); writeFileSync(note,"first");
    writeFileSync(h.config,JSON.stringify({hub:{server:{port},data_dir:h.data},servers:{a:backend,b:{...backend,env:{...backend.env,CREDENTIAL:"separate"}}}}));
    let hub = await serve(loadConfig(h.config));
    const call = (name: string,args: Dict = {}) => op("call_tool",{name,scope:"shared",arguments:args});
    try {
        await ready(op);
        const old = await call("a__read"), independent = await call("b__read");
        assert.equal((await call("a__read")).entry_id,old.entry_id);
        const seen = readFileSync(journal,"utf8").length, stale = call("a__read",{slow:true});
        await until(() => readFileSync(journal,"utf8").length > seen);
        assert.equal((await call("a__save",{value:"second"})).ok,true);
        const later = call("a__read",{slow:true});
        assert.equal((await stale).data.note,"first"); assert.equal((await later).data.note,"second");
        assert.equal((await call("a__read")).data.note,"second");
        assert.equal((await call("a__save",{value:"third",fail:true})).ok,false);
        assert.equal((await call("a__read")).data.note,"third");
        writeFileSync(dotenv,"ACCOUNT=fixture-secret-two"); assert.equal((await op("hub_reconnect",{server:"a",reload:true})).ok,true);
        assert.equal((await call("a__read")).data.account,"two"); assert.equal((await call("b__read")).entry_id,independent.entry_id);
        await hub.close(); writeFileSync(dotenv,"ACCOUNT=fixture-secret-three"); hub = await serve(loadConfig(h.config));
        await ready(op); assert.equal((await call("a__read")).data.account,"three");
        assert.equal((await call("b__read")).entry_id,independent.entry_id);
        assert.deepEqual((await op("hub_fetch",{entry_id:old.entry_id})).data,{account:"one",note:"first"});
    } finally { await hub.close(); }
    assert.ok(!readFileSync(h.file("data/archive.db")).includes(Buffer.from("fixture-secret-")));
});

test("permission, quota and parser errors stay local to the tool; a failed probe spares a busy write and recovers when idle", {timeout:45000}, async t => {
    const h = makeTempHub(t), port = await freePort(), op = client(port), file = h.file("scenario"), journal = h.file("journal");
    const secret = "local-permission-fixture", tools = [
        tool("denied",{fail:{kind:"http",status:403,body:"Missing export scope: "+secret}}),
        tool("quota",{fail:{kind:"rpc",code:-32000,message:"quota exceeded"}}),
        tool("parse",{fail:{kind:"isError",text:"SQL parser: invalid token FROM"}}), tool("fine"),
        tool("stalled",{fail:{kind:"hang"}}), tool("late",{delay_ms:5000}),
        tool("save",{delay_ms:7500,annotations:{readOnlyHint:false}})];
    const ping = (value: string) => writeFileSync(file,JSON.stringify({tools,ping:value}));
    ping("ok");
    const remote = await runHttpFake(t,{...h.env,FAKE_SCENARIO:file,FAKE_JOURNAL:journal});
    writeFileSync(h.config,JSON.stringify({hub:{data_dir:h.data,server:{port},lifecycle:{probe_interval_s:5,probe_timeout_s:1,call_timeout_s:10,backoff_initial_s:1}},servers:{r:{url:remote+"/mcp",transport:"streamable-http",headers:{"X-Example":secret}}}}));
    const hub = await serve(loadConfig(h.config));
    const events = () => existsSync(journal) ? readFileSync(journal,"utf8").trim().split("\n").map(l=>JSON.parse(l)) : [];
    const status = async () => (await op("hub_status",{server:"r"})).data.servers[0];
    const call = (name: string) => op("call_tool",{name:"r__"+name});
    try {
        await ready(op);
        const before = (await status()).last_ok_at;
        const [denied,quota,parser] = await Promise.all(["denied","quota","parse"].map(call));
        for (const r of [denied,quota,parser]) assert.equal(r.error.class,"upstream_error",JSON.stringify(r));
        assert.match(denied.error.message,/Missing export scope: \[redacted\]/);
        assert.match(quota.error.message,/quota exceeded/); assert.match(parser.error.message,/SQL parser: invalid token/);
        assert.equal((await call("fine")).ok,true);
        await until(async () => (await status()).last_ok_at > before);
        assert.equal((await status()).state,"ready"); assert.equal((await status()).failing,true);
        const cli = fileURLToPath(new URL("../../bin/starlock.js",import.meta.url));
        await assert.rejects(promisify(execFile)(process.execPath,[cli,"doctor","--config",h.config],{env:h.env,windowsHide:true}),
            (err: Error & {stdout?:string}) => JSON.parse(err.stdout!).issues[0].failed_tools.denied === "upstream_error");
        ping("hang"); const stalled = call("stalled"), p = await call("save");
        assert.equal(p.ok,true,JSON.stringify(p)); assert.equal(events().filter(e=>e.params?.name==="save").length,1);
        assert.equal(events().filter(e=>e.method==="initialize").length,1);
        const late = call("late");
        assert.equal((await stalled).error.class,"timeout");
        assert.equal((await call("fine")).error.class,"unavailable");
        assert.equal((await late).ok,true);
        await until(() => events().filter(e=>e.method==="initialize").length > 1);
        ping("ok"); await ready(op); assert.equal((await call("fine")).ok,true);
        assert.equal(events().filter(e=>e.params?.name==="quota").length,1);
    } finally { await hub.close(); }
});

test("doctor stays green after an ordinary tool error but keeps reporting a broken sign-in", {timeout:30000}, async t => {
    const h = makeTempHub(t), port = await freePort(), op = client(port);
    const failing = (text: string) => ({fail:{kind:"isError",text}});
    writeFileSync(h.file("tools"),JSON.stringify({tools:[tool("missing",failing("Issue 999 not found")),
        tool("rejected",{fail:{kind:"rpc",code:-32602,message:"Unknown project FOO"}}), tool("mail",failing("Authentication required: your session has expired"))]}));
    writeFileSync(h.config,JSON.stringify({hub:{server:{port},data_dir:h.data,lifecycle:{probe_interval_s:5}},servers:{x:{command:process.execPath,args:[fixturePath("fake-mcp-stdio")],env:{FAKE_SCENARIO:h.file("tools")}}}}));
    const hub = await serve(loadConfig(h.config));
    const status = async () => (await op("hub_status",{server:"x"})).data.servers[0];
    const cli = fileURLToPath(new URL("../../bin/starlock.js",import.meta.url));
    const doctor = () => promisify(execFile)(process.execPath,[cli,"doctor","--config",h.config],{env:h.env,windowsHide:true});
    try {
        await ready(op);
        for (const name of ["missing","rejected"]) assert.equal((await op("call_tool",{name:"x__"+name})).ok,false);
        assert.equal((await status()).failing,false); assert.equal((await status()).last_call.ok,false);
        assert.equal(JSON.parse((await doctor()).stdout).ok,true);
        assert.match((await op("call_tool",{name:"x__mail"})).error.message,/session has expired/);
        const before = (await status()).last_ok_at;
        await until(async () => (await status()).last_ok_at > before);
        assert.deepEqual((await status()).failed_tools,{mail:"upstream_error"});
        await assert.rejects(doctor(),(err: Error & {stdout?:string}) => JSON.parse(err.stdout!).ok === false);
    } finally { await hub.close(); }
});
