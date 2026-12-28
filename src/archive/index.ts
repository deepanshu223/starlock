import { DatabaseSync } from "node:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Config } from "../config/index.ts";
import { type Dict, type Entry, type Tool, type Label, HubError, scopePattern } from "../contracts/index.ts";
import { counters, addCounts, delta, block, type CallRecord, type Counters } from "../contracts/stats.ts";
import { isObject } from "../contracts/index.ts";
import { preparePrivateFile } from "../runtime/index.ts";
export function openArchive(cfg: Config, warn: (s: string) => void = () => { }) {
    const file = join(cfg.hub.data_dir, "archive.db");
    if (existsSync(file) && statSync(file).size) {
        const check = new DatabaseSync(file, { readOnly: true });
        try {
            if (!check.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hub_entries'").get())
                throw new Error("This data directory contains a different archive; set hub.data_dir to a fresh directory");
        }
        finally {
            check.close();
        }
    }
    preparePrivateFile(file);
    const db = new DatabaseSync(file);
    db.exec("PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
    db.exec("CREATE TABLE IF NOT EXISTS hub_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL,server TEXT NOT NULL,tool TEXT NOT NULL,label TEXT NOT NULL,scope TEXT,raw TEXT NOT NULL,format TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,size_bytes INTEGER NOT NULL);" +
        "CREATE INDEX IF NOT EXISTS hub_entries_key ON hub_entries(key,created_at DESC);CREATE INDEX IF NOT EXISTS hub_entries_expiry ON hub_entries(expires_at);" +
        "CREATE VIRTUAL TABLE IF NOT EXISTS hub_fts USING fts5(tool,body,tokenize='porter unicode61');" +
        "CREATE TRIGGER IF NOT EXISTS hub_unindex AFTER DELETE ON hub_entries BEGIN DELETE FROM hub_fts WHERE rowid=old.id; END;" +
        "CREATE TABLE IF NOT EXISTS hub_catalog (server TEXT PRIMARY KEY,tools TEXT NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS hub_tool_owners(name TEXT PRIMARY KEY,server TEXT NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS hub_reuse(server TEXT PRIMARY KEY, context TEXT NOT NULL, generation TEXT NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS hub_unsettled(server TEXT PRIMARY KEY, until INTEGER NOT NULL)");
    // Client sessions that said at initialize they can show forms. Kept across restarts; unknown sessions are never refused.
    db.exec("CREATE TABLE IF NOT EXISTS hub_clients(session TEXT PRIMARY KEY, capabilities TEXT NOT NULL, client TEXT NOT NULL, seen TEXT NOT NULL)");
    if (!db.prepare("SELECT 1 FROM pragma_table_info('hub_entries') WHERE name='original'").get())
        db.exec("ALTER TABLE hub_entries ADD COLUMN original TEXT");
    if (!db.prepare("SELECT 1 FROM pragma_table_info('hub_entries') WHERE name='indexed_bytes'").get())
        db.exec("ALTER TABLE hub_entries ADD COLUMN indexed_bytes INTEGER");
    // Entries longer than their indexed part. How much was indexed before the column existed is unknown, so those count
    // as indexed only up to 4 KB, the smallest setting allowed then; assuming more would silently miss matches past it.
    // The index keeps every ranked search from reading through the whole archive to find them.
    const indexed = "coalesce(indexed_bytes,4096)", partlyIndexed = "size_bytes>" + indexed;
    db.exec("DROP INDEX IF EXISTS hub_entries_partly_indexed; CREATE INDEX IF NOT EXISTS hub_entries_past_index ON hub_entries(id) WHERE " + partlyIndexed);
    const settings = cfg.hub.archive, now = () => new Date().toISOString();
    const usedPages = () => Number(db.prepare("SELECT (page_count-freelist_count)*page_size AS used FROM pragma_page_count,pragma_freelist_count,pragma_page_size").get()!.used);
    const budget = settings.max_size_mb * 1024 * 1024;
    function compact() {
        db.exec("INSERT INTO hub_fts(hub_fts) VALUES('optimize')");
        if (Number(db.prepare("PRAGMA auto_vacuum").get()!.auto_vacuum) === 0)
            db.exec("PRAGMA auto_vacuum=INCREMENTAL; VACUUM");
        db.exec("PRAGMA incremental_vacuum; PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE)");
    }
    db.exec("CREATE TABLE IF NOT EXISTS hub_call_stats(bucket TEXT NOT NULL,server TEXT NOT NULL,tool TEXT NOT NULL,counts TEXT NOT NULL,PRIMARY KEY(bucket,server,tool))");
    const statRow = db.prepare("SELECT counts FROM hub_call_stats WHERE bucket=? AND server=? AND tool=?"), putStat = db.prepare("INSERT OR REPLACE INTO hub_call_stats VALUES(?,?,?,?)");
    function increment(bucket: string, server: string, tool: string, d: Counters) {
        const row = statRow.get(bucket, server, tool);
        const c: Counters = row ? JSON.parse(String(row.counts)) : counters();
        addCounts(c, d);
        putStat.run(bucket, server, tool, JSON.stringify(c));
    }
    function transaction(fn: () => void) { db.exec("BEGIN IMMEDIATE"); try {
        fn();
        db.exec("COMMIT");
    }
    catch (e) {
        db.exec("ROLLBACK");
        throw e;
    } }
    let closed=false, sweepFlight:Promise<void>|undefined;
    function sweep(){return sweepFlight??=maintain().finally(()=>{sweepFlight=undefined;});}
    async function maintain() {
        const expire=db.prepare("DELETE FROM hub_entries WHERE id IN (SELECT id FROM hub_entries WHERE expires_at<=? LIMIT 500)");
        while(!closed && Number(expire.run(now()).changes)===500) await new Promise<void>(done=>setImmediate(done));
        if(closed)return;
        const rollBefore = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 13);
        transaction(() => {
            for (const row of db.prepare("SELECT * FROM hub_call_stats WHERE length(bucket)=13 AND bucket<?").all(rollBefore))
                increment(String(row.bucket).slice(0, 10), String(row.server), String(row.tool), JSON.parse(String(row.counts)));
            db.prepare("DELETE FROM hub_call_stats WHERE length(bucket)=13 AND bucket<?").run(rollBefore);
        });
        if (usedPages() > budget) {
            compact();
            const target = budget * 0.9; // Leave room for the next writes.
            if (usedPages() > budget) {
                warn("archive over size budget");
                let remaining=usedPages()-target;
                while (usedPages() > target) {
                    const rows = db.prepare("SELECT id,size_bytes," + indexed + " AS indexed FROM hub_entries ORDER BY id LIMIT 500").all();
                    if (!rows.length)
                        break;
                    const del = db.prepare("DELETE FROM hub_entries WHERE id=?");
                    transaction(() => { for (const row of rows) {
                        del.run(row.id!);
                        const n = Number(row.size_bytes);
                        remaining -= n + Math.min(n, Number(row.indexed));
                        if (remaining <= 0)
                            break;
                    } });
                    await new Promise<void>(done=>setImmediate(done));
                    if(closed)return;
                    if(remaining<=0){compact();remaining=usedPages()-target;}
                }
            }
        }
        if (statSync(file).size > budget)
            compact();
    }
    function parse(row: unknown): Entry | undefined { return row as Entry | undefined; }
    const get = (id: number) => parse(db.prepare("SELECT * FROM hub_entries WHERE id=? AND expires_at>?").get(id, now()));
    return {
        file, sweep,
        // Until this time, reads from the server are not reused: a write to it ended with an unknown outcome.
        unsettle(server: string, until: number) {
            db.prepare("INSERT INTO hub_unsettled VALUES(?,?) ON CONFLICT(server) DO UPDATE SET until=max(until,excluded.until)").run(server, until);
        },
        rememberClient(session: string, capabilities: unknown, client: string) {
            db.prepare("INSERT OR REPLACE INTO hub_clients(session, capabilities, client, seen) VALUES(?,?,?,?)").run(session, JSON.stringify(capabilities), client, now());
            db.prepare("DELETE FROM hub_clients WHERE seen<?").run(new Date(Date.now() - 30 * 86400000).toISOString());
        },
        client(session: string): { capabilities: unknown; name: string } | undefined {
            const row = db.prepare("SELECT capabilities, client FROM hub_clients WHERE session=?").get(session);
            return row ? { capabilities: JSON.parse(String(row.capabilities)), name: String(row.client) } : undefined;
        },
        unsettled(): Map<string, number> {
            return new Map(db.prepare("SELECT server,until FROM hub_unsettled WHERE until>?").all(Date.now()).map(r => [String(r.server), Number(r.until)]));
        },
        generation(server: string, context: string, rotate = false): string {
            const row = db.prepare("SELECT context,generation FROM hub_reuse WHERE server=?").get(server);
            if (!rotate && row?.context === context) return String(row.generation);
            const generation = randomUUID();
            db.prepare("INSERT OR REPLACE INTO hub_reuse VALUES(?,?,?)").run(server, context, generation);
            return generation;
        },
        store(key: string, n: string, tool: string, label: Label, scope: string | null, raw: string, format: Entry["format"], original?: string) {
            const created = Date.now(), bytes = Buffer.byteLength(raw), cap = settings.index_max_kb * 1024;
            db.exec("BEGIN IMMEDIATE");
            try {
                const id = Number(db.prepare("INSERT INTO hub_entries(key,server,tool,label,scope,raw,format,created_at,expires_at,size_bytes,original,indexed_bytes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
                    .run(key, n, tool, label, scope, raw, format, new Date(created).toISOString(), new Date(created + settings.ttl_days * 86400000).toISOString(), bytes, original ?? null, Math.min(bytes, cap)).lastInsertRowid);
                db.prepare("INSERT INTO hub_fts(rowid,tool,body) VALUES(?,?,?)").run(id, tool, Buffer.from(raw).subarray(0, cap).toString());
                db.exec("COMMIT");
                return get(id)!;
            }
            catch (e) {
                db.exec("ROLLBACK");
                throw e;
            }
        },
        get, latest: (tool: string) => parse(db.prepare("SELECT * FROM hub_entries WHERE tool=? AND expires_at>? ORDER BY id DESC LIMIT 1").get(tool, now())),
        reusable: (key: string) => settings.reuse_max_age_min > 0 ? parse(db.prepare("SELECT * FROM hub_entries WHERE key=? AND label='read' AND expires_at>? AND created_at>=? ORDER BY id DESC LIMIT 1")
            .get(key, now(), new Date(Date.now() - settings.reuse_max_age_min * 60000).toISOString())) : undefined,
        async search(p: {
            scope?: string;
            tool?: string;
            since_hours?: number;
            query?: string;
            mode?: "bm25" | "substring";
            limit?: number;
        }) {
            const where = ["expires_at>?"], args: (string | number)[] = [now()];
            if (p.scope) {
                if (!scopePattern.test(p.scope))
                    throw new HubError("bad_request", "Invalid scope");
                where.push("scope=?");
                args.push(p.scope);
            }
            if (p.tool) {
                where.push("e.tool GLOB ?");
                args.push(p.tool.replaceAll("[", "[[]").replaceAll("?", "[?]"));
            }
            if (p.since_hours) {
                where.push("created_at>=?");
                args.push(new Date(Date.now() - p.since_hours * 3600000).toISOString());
            }
            const words = p.query?.trim().split(/\s+/u).filter(Boolean) ?? [], terms = words.slice(0, 32), limit = p.limit ?? cfg.hub.search.default_limit;
            const select = "SELECT id AS entry_id,e.tool,scope,label,created_at,size_bytes,substr(raw,1,200) AS preview FROM hub_entries e ";
            let bounded = false, unread = false;
            const plain = async (max = limit, only = "", shown: number[] = []) => {
                if (!terms.length)
                    return db.prepare(select + "WHERE " + where.join(" AND ") + " ORDER BY id DESC LIMIT ?").all(...args, limit);
                // Yield often enough to keep other clients served, and tell the caller when a scan was incomplete.
                const hits = [], started = performance.now();
                let bytes = 0, resumed = started, cursor = Number.MAX_SAFE_INTEGER;
                const candidates = db.prepare("SELECT id,size_bytes FROM hub_entries e WHERE " + where.join(" AND ") + only + " AND id<? ORDER BY id DESC LIMIT 200");
                const match = db.prepare(select + "WHERE id=? AND " + terms.map(() => "instr(lower(raw),lower(?))>0").join(" AND "));
                for (;;) {
                    const batch = candidates.all(...args, ...shown, cursor);
                    if (!batch.length)
                        break;
                    for (const row of batch) {
                        cursor = Number(row.id);
                        bytes += Number(row.size_bytes);
                        if (bytes > 256 * 1024 * 1024 || performance.now() - started >= 2000) {
                            bounded = true;
                            return hits;
                        }
                        const found = match.get(cursor, ...terms);
                        if (found)
                            hits.push(found);
                        if (hits.length >= max)
                            return hits;
                        if (performance.now() - resumed >= 20) {
                            await new Promise<void>(r => setImmediate(r));
                            resumed = performance.now();
                        }
                    }
                }
                return hits;
            };
            let mode = "list", fallback = false, rows: Dict[];
            if (terms.length && p.mode !== "substring") {
                rows = db.prepare(select + "JOIN hub_fts ON hub_fts.rowid=e.id WHERE " + where.join(" AND ") + " AND hub_fts MATCH ? ORDER BY rank,e.id DESC LIMIT ?")
                    .all(...args, terms.map(t => '"' + t.replaceAll('"', '""') + '"').join(" AND "), limit);
                mode = "bm25";
                if (!rows.length) {
                    rows = await plain();
                    mode = "substring";
                    fallback = true;
                }
                else {
                    // The index may hold only the start of a large result, so also read those the ranking did not return.
                    const shown = rows.map(r => Number(r.entry_id)), only = " AND " + partlyIndexed + " AND id NOT IN (" + shown.map(() => "?").join() + ")";
                    if (rows.length < limit)
                        rows.push(...(await plain(limit - rows.length, only, shown)).map(r => ({ ...r, ranked: false })));
                    else
                        unread = Boolean(db.prepare("SELECT 1 FROM hub_entries e WHERE " + where.join(" AND ") + only + " LIMIT 1").get(...args, ...shown));
                }
            }
            else {
                rows = await plain();
                if (terms.length)
                    mode = "substring";
            }
            return { results: rows.map(r => ({ ...r, age_s: Math.floor((Date.now() - Date.parse(String(r.created_at))) / 1000) })), mode_used: mode, fallback_used: fallback,
                warnings: [...(bounded ? ["Search reached its scan limit; narrow the scope, tool, or time range"] : []),
                    ...(unread ? ["Larger results were not searched past their indexed part because the limit was reached; raise the limit or narrow the search"] : []), ...(words.length > terms.length ? ["Search used the first 32 terms"] : [])] };
        },
        snapshot(n: string): Tool[] {
            const row = db.prepare("SELECT tools FROM hub_catalog WHERE server=?").get(n);
            if (!row)
                return [];
            try {
                const v: unknown = JSON.parse(String(row.tools));
                if (Array.isArray(v) && v.every(t => isObject(t) && typeof t.name === "string" && isObject(t.inputSchema) && (t.description === undefined || typeof t.description === "string")))
                    return v;
            }
            catch { }
            warn("Ignoring unreadable catalog snapshot for " + n);
            return [];
        },
        owners() { return new Map(db.prepare("SELECT name,server FROM hub_tool_owners").all().map(r => [String(r.name), String(r.server)])); },
        saveSnapshot(n: string, tools: Tool[], owned: string[] = []) {
            transaction(() => {
                db.prepare("INSERT OR REPLACE INTO hub_catalog VALUES(?,?)").run(n, JSON.stringify(tools));
                db.prepare("DELETE FROM hub_tool_owners WHERE server=?").run(n);
                const put = db.prepare("INSERT OR REPLACE INTO hub_tool_owners VALUES(?,?)");
                for (const name of owned)
                    put.run(name, n);
            });
        },
        recordCall(r: CallRecord) { transaction(() => increment(new Date(r.at).toISOString().slice(0, 13), r.server, r.tool, delta(r))); },
        history(only?: string) {
            const cutoff = new Date(Date.now() - 23 * 3600000).toISOString().slice(0, 13);
            const day = new Map<string, {
                server: string;
                tool: string;
                counts: Counters;
            }>(), all = new Map<string, {
                server: string;
                tool: string;
                counts: Counters;
            }>();
            let first: string | null = null;
            const rows = only ? db.prepare("SELECT * FROM hub_call_stats WHERE server=? ORDER BY bucket").iterate(only) : db.prepare("SELECT * FROM hub_call_stats ORDER BY bucket").iterate();
            for (const row of rows) {
                const server = String(row.server), tool = String(row.tool), bucket = String(row.bucket), k = JSON.stringify([server, tool]), c: Counters = JSON.parse(String(row.counts));
                first ??= bucket;
                for (const map of bucket >= cutoff ? [all, day] : [all]) {
                    const r = map.get(k) ?? { server, tool, counts: counters() };
                    addCounts(r.counts, c);
                    map.set(k, r);
                }
            }
            return { last_24h: block(day.values()), all_time: block(all.values()), all_time_from: first ? first + (first.length === 10 ? "T00:00:00.000Z" : ":00:00.000Z") : null };
        },
        stats: () => ({ ...db.prepare("SELECT count(*) AS entries,coalesce(sum(size_bytes),0) AS size_bytes FROM hub_entries WHERE expires_at>?").get(now()), db_bytes: statSync(file).size, used_bytes: usedPages() }),
        optimize: () => {if (!closed && !sweepFlight) compact();}, close: () => {if (!closed) {closed=true; db.close();}}
    };
}
export type Archive = ReturnType<typeof openArchive>;
