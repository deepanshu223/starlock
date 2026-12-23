import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeTempHub } from "./helpers/temp-hub.ts";
import { loadConfig } from "../src/config/index.ts";
import { shape, decode } from "../src/shaping/index.ts";
import { openArchive } from "../src/archive/index.ts";
import { shutdownWithin } from "../src/runtime/shutdown.ts";
import { logger } from "../src/runtime/index.ts";
test("the shared shutdown deadline forces cleanup even if a close never settles", async () => {
    let forced = 0;
    await assert.rejects(shutdownWithin(30, () => new Promise(() => { }), () => { forced++; }), /deadline exceeded/);
    assert.equal(forced, 1);
});
test("one bad OAuth callback disables just that backend", t => {
    const h = makeTempHub(t, { config: { servers: { ok: { command: "node" }, bad: { url: "https://example.org/mcp", transport: "streamable-http", oauth: { redirect_uri: "http://localhost:12345/auth/callback" } } } } });
    const cfg = loadConfig(h.config);
    assert.equal(cfg.servers.ok!.disabled, false);
    assert.equal(cfg.servers.bad!.disabled, true);
    assert.match(cfg.servers.bad!.disabled_reason!, /invalid_config.*redirect_uri/);
});
test("raw table and NDJSON pages preserve whole source rows and row offsets", t => {
    const h = makeTempHub(t), cfg = loadConfig(h.config);
    for (const [header, rows] of [
        ["a,b,c\r\n", ['1,"hello,\r\nworld",3\r\n', '2,"a ""quote""",4\r\n', '3,none,5']],
        ["x\ty\tz\n", ["1\té\tz\n", "2\t🌧\tz\n", "3\tlast\tz\n"]],
        ["", ['{"a":1}\n', '{"a":2}\n', '{"a":3}']]
    ] as const) {
        const s = shape(decode({ content: [{ type: "text", text: header + rows.join("") }] }), cfg, undefined, "lookup");
        for (let i = 0; i < rows.length; i++) {
            const page = s.render("raw", { fetch: true, max_bytes: 80, limit: 1, offset: i, id: 5 });
            assert.equal(page.data, header + rows[i]);
            assert.deepEqual(page.items, { shown: 1, total: 3, offset: i });
            assert.equal((page.next as {
                offset?: number;
            })?.offset, i + 1 < rows.length ? i + 1 : undefined);
        }
    }
});
test("snippets count every match and identify the matching list item", t => {
    const cfg = loadConfig(makeTempHub(t).config);
    const s = shape(decode({ content: [{ type: "text", text: JSON.stringify([{ msg: "Rain and rain" }, { msg: "rain" }]) }] }), cfg, undefined, "lookup");
    const page = s.render("snippet", { query: "rain", fetch: true, id: 5 }).data as {
        matches: number;
        windows: {
            item: number;
        }[];
    };
    assert.equal(page.matches, 3);
    assert.deepEqual(page.windows.map(w => w.item), [0, 1]);
});
test("an unreadable catalog snapshot does not prevent other backends loading", t => {
    const h = makeTempHub(t), cfg = loadConfig(h.config), a = openArchive(cfg);
    a.saveSnapshot("good", [{ name: "go", inputSchema: { type: "object" } }]);
    a.close();
    const db = new DatabaseSync(join(h.data, "archive.db"));
    db.prepare("INSERT INTO hub_catalog VALUES(?,?)").run("broken", "{not json");
    db.close();
    const b = openArchive(cfg);
    try {
        assert.deepEqual(b.snapshot("broken"), []);
        assert.equal(b.snapshot("good")[0]?.name, "go");
    }
    finally {
        b.close();
    }
});
test("the archive budget includes index pages, even if the payload sum fits", async (t) => {
    const h = makeTempHub(t);
    writeFileSync(h.config, JSON.stringify({ hub: { data_dir: h.data, archive: { max_size_mb: 16 } }, servers: {} }));
    const a = openArchive(loadConfig(h.config));
    try {
        const raw = Array.from({ length: 7000 }, (_, i) => "measurement-" + i).join(" ");
        const ids = [];
        for (let i = 0; i < 135; i++)
            ids.push(a.store(String(i), "t", "t__q", "read", null, raw, "text").id);
        assert.ok(Buffer.byteLength(raw) * ids.length < 16 * 1024 * 1024);
        await a.sweep();
        assert.ok(!a.get(ids[0]!));
        assert.ok(a.get(ids.at(-1)!));
        const db = new DatabaseSync(a.file, { readOnly: true });
        try {
            const row = db.prepare("SELECT (page_count-freelist_count)*page_size AS used FROM pragma_page_count,pragma_freelist_count,pragma_page_size").get()!;
            assert.ok(Number(row.used) <= 16 * 1024 * 1024);
            assert.ok(statSync(a.file).size <= 16 * 1024 * 1024);
        }
        finally {
            db.close();
        }
    }
    finally {
        a.close();
    }
});
test("runtime log redacts fields, configured values and email addresses", t => {
    const h = makeTempHub(t, { dotenv: "FIXTURE_KEY=fixture-secret-value" });
    const log = logger(loadConfig(h.config));
    log("warn", "test", "Bearer local-example a@example.com fixture-secret-value", { headers: { x: "private_header" }, secret: "private_field" });
    const line = readFileSync(join(h.data, "logs", "hub.log"), "utf8");
    assert.doesNotMatch(line, /fixture-secret-value|private_header|private_field|Bearer local-example|\ba@example\.com/);
    assert.match(line, /redacted/);
});

test("repeated source links stay whole in budgeted summaries and oversized links point back to the exact result", t => {
    const cfg = loadConfig(makeTempHub(t).config);
    cfg.hub.shaping.summary_max_kb = 1;
    const shared = "https://learn.microsoft.com/en-us/azure/azure-functions/functions-bindings-storage-blob-trigger?tabs=python-v2#configuration";
    const huge = shared + "&context=" + "deployment-".repeat(140);
    const rows = Array.from({length:10}, (_, i) => ({
        title:"Configure a storage trigger " + i,
        content:"Guidance on event delivery and binding configuration. ".repeat(20),
        contentUrl:i === 2 ? huge : shared
    }));
    const s = shape(decode({content:[{type:"text",text:JSON.stringify({results:rows})}]}),cfg,undefined,"lookup");
    for (const offset of [0,2]) {
        const summary = s.render("summary",{id:42,offset,fetch:true});
        assert.equal(summary.mode,"summary");
        const body = String(summary.data);
        assert.ok(Buffer.byteLength(body) <= 1024);
        assert.match(body,/contentUrl/); assert.match(body,/hub_fetch entry_id=42 view=raw/);
        if (offset === 0) assert.equal(body.split(shared).length - 1,2);
        else { assert.match(body,/\[link in full response\]/); assert.ok(!body.includes("https:")); }
        const raw = s.render("raw",{id:42,offset,limit:1,fetch:true}).data as {results:typeof rows};
        assert.equal(raw.results[0]?.contentUrl,rows[offset]?.contentUrl);
    }
});

test("Python-style duplicate results show one payload, keep their table, and stay exact", t => {
    const cfg = loadConfig(makeTempHub(t).config);
    const rows = Array.from({length:200}, (_, i) => ({id:i,title:"Ticket " + i,body:"words ".repeat(20)}));
    const block = (v: unknown) => ({type:"text",text:typeof v === "string" ? v : JSON.stringify(v)});
    // These servers wrap a non-object return as {result: value}; the text is the bare value or one block per item.
    for (const r of [
        {content:rows.map(block),structuredContent:{result:rows}},
        {content:[block(rows)],structuredContent:{result:rows}},
        {content:rows.map(block)}
    ]) {
        const d = decode(r), view = shape(d,cfg,undefined,"lookup").render("auto",{id:1});
        assert.deepEqual(d.value,rows);
        assert.equal(view.mode,"summary");
        assert.match(String(view.data),/^\[200 items, showing 1-\d+\]\{id,title,body\}/);
        assert.deepEqual(JSON.parse(d.original!),r);
    }
    const prose = decode({content:[block("# Guide\nRead this.")],structuredContent:{result:"# Guide\nRead this."}});
    assert.equal(prose.value,"# Guide\nRead this."); assert.equal(prose.format,"text");
    assert.deepEqual(decode({content:[block("a.txt"),block("7")],structuredContent:{result:["a.txt","7"]}}).value,["a.txt","7"]);
    // The SDK has already rounded structured numbers; the text is the exact copy.
    const big = '{"id":1234567890123456789}';
    assert.equal(decode({content:[block(big)],structuredContent:{result:JSON.parse(big)}}).raw,big);
    assert.equal(decode({content:[block(big),block(big)]}).raw,"[" + big + "," + big + "]");
    // Anything that is not a duplicate keeps every part.
    for (const r of [
        {content:[block("Revenue fell. Source: https://example.org/q3")],structuredContent:{result:-4}},
        {content:[block(rows[0]),block(rows[1])],structuredContent:{result:[rows[0],rows[2]]}},
        {content:[block(rows[0])],structuredContent:{result:rows[0],note:"extra"}}
    ]) {
        const d = decode(r);
        assert.equal(d.format,"mcp_result"); assert.deepEqual(d.value,r);
    }
    assert.equal(decode({content:[block("Two notes"),block(rows[0])]}).format,"mcp_content");
    // A value the structured copy calls a string stays a string, even when its text looks like a number.
    for (const id of ["123", "true", "null", '{"a":1}']) {
        const d = decode({content:[block(id)],structuredContent:{result:id}});
        assert.equal(d.value,id); assert.equal(d.format,"text");
    }
    assert.equal(decode({content:[block('"123"')],structuredContent:{result:"123"}}).value,"123");
});

test("summary cells cut prose and long IDs visibly, and never leave half a link", t => {
    const cfg = loadConfig(makeTempHub(t).config);
    const link = (i: number) => "https://docs.example.org/functions/storage-trigger/configuration/reference?tabs=python&item=" + i;
    const rows = Array.from({length:10}, (_, i) => ({
        id:"ari:cloud:tracker:" + "0123456789abcdef".repeat(5) + ":issue/" + i,
        contentUrl:link(i),
        content:"See [the configuration reference](" + link(i) + ") first. " + "Guidance on event delivery. ".repeat(60),
        note:"🌳".repeat(90)
    }));
    const view = shape(decode({content:[{type:"text",text:JSON.stringify({results:rows})}]}),cfg,undefined,"lookup").render("summary",{id:9});
    const body = String(view.data), lines = body.split("\n").slice(1,11);
    assert.match(body,/^\[10 items, showing 1-10\]/);
    assert.equal(new Set(lines.map(l => l.split(",")[0])).size,10);
    for (const [i,line] of lines.entries()) {
        assert.match(line,/^ari:cloud:tracker:[^,]*…[^,]*issue\/\d,/);
        assert.equal(line.split(link(i)).length - 1,1);
        assert.deepEqual(line.match(/https?:\/\/[^\s,"]+/g),[link(i)]);
        assert.match(line,/\[link in full response\]…/);
        assert.ok(line.includes("🌳".repeat(79) + "…") && !line.includes("\ufffd"));
    }
});
