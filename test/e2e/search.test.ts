import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { makeTempHub, freePort } from "../helpers/temp-hub.ts";
import { fixturePath } from "../helpers/live-backend.ts";
import { loadConfig } from "../../src/config/index.ts";
import { openArchive } from "../../src/archive/index.ts";
import { serve } from "../../src/main.ts";
import type { Dict } from "../../src/contracts/index.ts";

const limitReached = /^Larger results were not searched past their indexed part because the limit was reached/;
// The word comes after `kb` KB of filler, so an index shorter than that never sees it.
const large = (word: string, kb = 8) => "report " + "filler ".repeat(Math.ceil(kb * 1024 / 7)) + word;
const small = (word: string) => "a short note about " + word;

function setup(t: TestContext, index_max_kb = 4) {
    const h = makeTempHub(t);
    const open = (archive: Dict = { index_max_kb }) => {
        writeFileSync(h.config, JSON.stringify({ hub: { data_dir: h.data, archive }, servers: {} }));
        return openArchive(loadConfig(h.config));
    };
    const edit = (sql: string, ...args: (string | number)[]) => {
        const db = new DatabaseSync(h.file("data/archive.db"));
        try { return db.prepare(sql).all(...args); } finally { db.close(); }
    };
    return { open, edit };
}
const put = (a: ReturnType<typeof openArchive>, raw: string, o: { scope?: string; tool?: string } = {}) =>
    a.store("key", "s", o.tool ?? "s__lookup", "read", o.scope ?? null, raw, "text").id;
const found = (r: Awaited<ReturnType<ReturnType<typeof openArchive>["search"]>>) => (r.results as Dict[]).map(e => e.ranked === false ? -Number(e.entry_id) : Number(e.entry_id));

test("a ranked search also finds a word past the indexed part of a large result, and lists it last as unranked", async t => {
    const { open, edit } = setup(t), a = open();
    try {
        const near = put(a, small("needle")), far = put(a, large("needle")), other = put(a, large("haystack"));
        const r = await a.search({ query: "needle" });
        assert.deepEqual(found(r), [near, -far]);
        assert.ok(!("ranked" in r.results[0]!));
        assert.equal(r.mode_used, "bm25"); assert.equal(r.fallback_used, false); assert.deepEqual(r.warnings, []);
        // One word is indexed and the other is not; every word still has to match.
        put(a, small("report needle"));
        assert.ok(found(await a.search({ query: "report needle" })).includes(-far));
        assert.ok(!found(await a.search({ query: "report needle" })).includes(-other));
        // A large result that is ranked already is not listed again.
        assert.deepEqual(found(await a.search({ query: "filler" })), [other, far]);
        assert.deepEqual(edit("SELECT id,indexed_bytes FROM hub_entries WHERE id IN (?,?) ORDER BY id", near, far).map(r => r.indexed_bytes), [Buffer.byteLength(small("needle")), 4096]);
    }
    finally { a.close(); }
});

test("a search that reaches its limit says when larger results were not read past the index", async t => {
    const { open } = setup(t), a = open();
    try {
        const near = put(a, small("needle"), { scope: "both" }), far = put(a, large("needle"), { scope: "both" });
        put(a, small("needle"), { scope: "small-only" });
        const full = await a.search({ query: "needle", scope: "both", limit: 1 });
        assert.deepEqual(found(full), [near]);
        assert.equal(full.warnings.length, 1); assert.match(full.warnings[0]!, limitReached);
        const raised = await a.search({ query: "needle", scope: "both", limit: 2 });
        assert.deepEqual(found(raised), [near, -far]); assert.deepEqual(raised.warnings, []);
        // Nothing was left unread: no larger result matches the filters, or the only one is already shown.
        assert.deepEqual((await a.search({ query: "needle", scope: "small-only", limit: 1 })).warnings, []);
        assert.deepEqual((await a.search({ query: "report", scope: "both", limit: 1 })).warnings, []);
        // The added hits respect the limit too, newest first.
        const newest = put(a, large("needle"), { scope: "both" });
        assert.deepEqual(found(await a.search({ query: "needle", scope: "both", limit: 2 })), [near, -newest]);
    }
    finally { a.close(); }
});

test("scope, tool and age filters apply to the results found past the index", async t => {
    const { open, edit } = setup(t), a = open();
    try {
        const near = put(a, small("needle"), { scope: "one", tool: "s__lookup" });
        const match = put(a, large("needle"), { scope: "one", tool: "s__lookup" });
        const scope = put(a, large("needle"), { scope: "two", tool: "s__lookup" });
        const tool = put(a, large("needle"), { scope: "one", tool: "other__lookup" });
        const old = put(a, large("needle"), { scope: "one", tool: "s__lookup" });
        edit("UPDATE hub_entries SET created_at=? WHERE id=?", new Date(Date.now() - 5 * 3600000).toISOString(), old);
        const expired = put(a, large("needle"), { scope: "one", tool: "s__lookup" });
        edit("UPDATE hub_entries SET expires_at=? WHERE id=?", new Date(Date.now() - 1000).toISOString(), expired);
        assert.deepEqual(found(await a.search({ query: "needle", scope: "one" })), [near, -old, -tool, -match]);
        assert.deepEqual(found(await a.search({ query: "needle", tool: "s__*" })), [near, -old, -scope, -match]);
        assert.deepEqual(found(await a.search({ query: "needle", scope: "one", tool: "s__*", since_hours: 1 })), [near, -match]);
    }
    finally { a.close(); }
});

test("entries from an archive made under the old 64 KB index are still searched in full", async t => {
    const { open, edit } = setup(t);
    const before = open({ index_max_kb: 64 }), near = put(before, small("needle")), far = put(before, large("needle", 70));
    before.close();
    // Take the archive back to the layout it had before the hub recorded how much it indexes.
    for (const { name } of edit("SELECT name FROM sqlite_master WHERE type='index' AND sql LIKE '%indexed_bytes%'")) edit("DROP INDEX " + name);
    edit("ALTER TABLE hub_entries DROP COLUMN indexed_bytes");
    const a = open({});
    try {
        assert.deepEqual(edit("SELECT indexed_bytes FROM hub_entries").map(r => r.indexed_bytes), [null, null]);
        assert.deepEqual(found(await a.search({ query: "needle" })), [near, -far]);
        // The new default indexes 1 MB, so a result of the same size is now ranked.
        const now = put(a, large("needle", 70));
        assert.deepEqual(new Set(found(await a.search({ query: "needle" }))), new Set([near, now, -far]));
    }
    finally { a.close(); }
});

test("an older archive indexed under a small custom setting is searched in full, whichever version opened it last", async t => {
    const { open, edit } = setup(t);
    const before = open({ index_max_kb: 4 }), near = put(before, small("needle")), far = put(before, large("needle", 9.6));
    before.close();
    const indexes = () => edit("SELECT name FROM sqlite_master WHERE type='index' AND sql LIKE '%indexed_bytes%'").map(r => String(r.name));
    for (const upgraded of [false, true]) {
        for (const name of indexes()) edit("DROP INDEX " + name);
        edit("ALTER TABLE hub_entries DROP COLUMN indexed_bytes");
        if (upgraded) {
            // As a later build left it: the column is there, unknown for these entries, with an index that assumed 64 KB.
            edit("ALTER TABLE hub_entries ADD COLUMN indexed_bytes INTEGER");
            edit("CREATE INDEX hub_entries_partly_indexed ON hub_entries(id) WHERE size_bytes>coalesce(indexed_bytes,65536)");
        }
        const a = open({});
        try {
            assert.ok(Number(edit("SELECT size_bytes FROM hub_entries WHERE id=?", far)[0]!.size_bytes) < 10240);
            assert.deepEqual(found(await a.search({ query: "needle" })), [near, -far], "upgraded: " + upgraded);
            assert.equal(indexes().length, 1);
            assert.ok(!indexes().includes("hub_entries_partly_indexed"));
        }
        finally { a.close(); }
    }
});

test("the scan past the index keeps its size bound and warns when it stops early", async t => {
    const { open, edit } = setup(t), a = open();
    try {
        const near = put(a, small("needle")), far = put(a, large("needle"));
        edit("UPDATE hub_entries SET size_bytes=? WHERE id=?", 300 * 1024 * 1024, far);
        const r = await a.search({ query: "needle" });
        assert.deepEqual(found(r), [near]); assert.match(r.warnings.join(), /^Search reached its scan limit/);
    }
    finally { a.close(); }
});

test("agents and the terminal both see unranked hits and the limit warning", { timeout: 30000 }, async t => {
    const h = makeTempHub(t), port = await freePort();
    const tool = (name: string, text: string) => ({ name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true }, respond: { text } });
    writeFileSync(h.file("tools"), JSON.stringify({ tools: [tool("note", small("needle")), tool("report", large("needle"))] }));
    writeFileSync(h.config, JSON.stringify({ hub: { server: { port }, data_dir: h.data, archive: { index_max_kb: 4 } },
        servers: { x: { command: process.execPath, args: [fixturePath("fake-mcp-stdio")], env: { FAKE_SCENARIO: h.file("tools") } } } }));
    const hub = await serve(loadConfig(h.config));
    const op = async (name: string, args: Dict = {}) => (await (await fetch("http://127.0.0.1:" + port + "/mcp", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()).result.structuredContent;
    const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
        [fileURLToPath(new URL("../../bin/starlock.js", import.meta.url)), "search", "needle", ...args, "--config", h.config], { env: h.env, windowsHide: true })).stdout);
    try {
        const end = Date.now() + 15000;
        while ((await op("hub_status")).data.servers[0].state !== "ready") { if (Date.now() > end) assert.fail("The backend did not start"); await delay(30); }
        const note = await op("call_tool", { name: "x__note", scope: "run" }), report = await op("call_tool", { name: "x__report", scope: "run" });
        for (const r of [await op("hub_search", { query: "needle" }), await cli()]) {
            assert.deepEqual(r.data.results.map((e: Dict) => [e.entry_id, e.ranked]), [[note.entry_id, undefined], [report.entry_id, false]]);
            assert.equal(r.warnings, undefined);
        }
        for (const r of [await op("hub_search", { query: "needle", limit: 1 }), await cli("--limit", "1")]) {
            assert.equal(r.data.results.length, 1); assert.match(r.warnings[0], limitReached);
        }
    }
    finally { await hub.close(); }
});
