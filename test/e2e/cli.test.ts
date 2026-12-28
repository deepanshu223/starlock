import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadConfig } from "../../src/config/index.ts";
import { serve } from "../../src/main.ts";
import { fixturePath } from "../helpers/live-backend.ts";
import { freePort, makeTempHub } from "../helpers/temp-hub.ts";

async function cli(args: string[], env: NodeJS.ProcessEnv, input?: string) {
    const bin = fileURLToPath(new URL("../../bin/starlock.js", import.meta.url));
    const child = spawn(process.execPath, [bin, ...args], { env, windowsHide: true, stdio: "pipe" });
    const finished = once(child, "close");
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", part => { stdout += part; });
    child.stderr.setEncoding("utf8").on("data", part => { stderr += part; });
    child.stdin.end(input);
    const [code] = await finished;
    return { code, stdout, stderr };
}

test("terminal commands share the daemon's connections, archive and log", { timeout: 30000 }, async t => {
    const h = makeTempHub(t), port = await freePort();
    const scenario = h.file("backend.json"), journal = h.file("requests.jsonl");
    writeFileSync(scenario, JSON.stringify({tools: [{name:"record",inputSchema:{type:"object"}}]}));
    writeFileSync(h.config, JSON.stringify({hub:{server:{port},data_dir:h.data},servers:{
        notes:{command:process.execPath,args:[fixturePath("fake-mcp-stdio")],
            env:{FAKE_SCENARIO:"$STARLOCK_TEST_CLI_SCENARIO_PATH",FAKE_JOURNAL:journal}}
    }}));
    const hub = await serve(loadConfig(h.config));
    try {
        const doctor = await cli(["doctor"], h.env);
        assert.equal(doctor.code, 1);
        assert.equal(JSON.parse(doctor.stdout).issues[0].server, "notes");

        writeFileSync(h.file(".env"), "STARLOCK_TEST_CLI_SCENARIO_PATH=" + scenario);
        const reload = await cli(["reload", "notes"], h.env);
        assert.equal(reload.code, 0, reload.stderr + reload.stdout);
        assert.equal(JSON.parse(reload.stdout).data.state, "ready");
        const found = await cli(["find", "notes__"], h.env);
        assert.deepEqual(JSON.parse(found.stdout).data.tools.map((e: { name: string }) => e.name), ["notes__record"]);

        const args = {text:"résumé & notes", rows:[1, false, null]};
        const call = await cli(["call","notes__record","--args-file","-","--scope","cli-run"], h.env, JSON.stringify(args));
        assert.equal(call.code, 0, call.stderr + call.stdout);
        const entry = JSON.parse(call.stdout);
        assert.deepEqual(entry.data, args);
        const search = await cli(["search","--scope","cli-run"], h.env);
        assert.equal(JSON.parse(search.stdout).data.results[0].entry_id, entry.entry_id);
        const fetched = await cli(["fetch",String(entry.entry_id),"--view","raw"], h.env);
        assert.deepEqual(JSON.parse(fetched.stdout).data, args);

        const bad = await cli(["call","notes__record","--arg","text=a","--args","{}"], h.env);
        assert.equal(bad.code, 2); assert.equal(bad.stdout, "");
        const unknown = await cli(["describe", "missing"], h.env);
        assert.equal(unknown.code, 1); assert.equal(JSON.parse(unknown.stdout).error.class, "unknown_tool");
        const records = readFileSync(journal, "utf8").trim().split("\n").map(l => JSON.parse(l));
        assert.equal(records.filter(r => r.method === "tools/call").length, 1);
        assert.equal(records.filter(r => r.method === "initialize").length, 1);
    } finally { await hub.close(); }

    const logs = await cli(["logs"], h.env);
    assert.equal(logs.code, 0, logs.stderr);
    assert.ok(logs.stdout.trim().split("\n").some(l => JSON.parse(l).op === "call_tool"));
});

test("logs explains a missing log instead of failing on the file", async t => {
    const h = makeTempHub(t);
    writeFileSync(h.config, JSON.stringify({ hub: { data_dir: h.data }, servers: { quiet: { command: process.execPath } } }));
    const server = await cli(["logs", "quiet"], h.env);
    assert.equal(server.code, 0, server.stderr);
    assert.equal(server.stdout, "");
    assert.match(server.stderr, /^quiet has not written anything to its standard error yet/);
    const hub = await cli(["logs"], h.env);
    assert.equal(hub.code, 1);
    assert.match(hub.stderr, /^There is no hub log in .* yet/);
});

test("a dropped write reply is reported without replaying the request", async t => {
    const h = makeTempHub(t);
    let requests = 0;
    const server = createServer((req, res) => {
        req.resume(); req.on("end", () => { requests++; res.destroy(); });
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    try {
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const result = await cli(["call","notes__record","--url","http://127.0.0.1:" + address.port + "/mcp"], h.env);
        assert.equal(requests, 1); assert.equal(result.code, 1); assert.equal(result.stdout, "");
        assert.match(result.stderr, /check whether the action happened/i);
    } finally { await new Promise<void>(r => server.close(() => r())); }
});
