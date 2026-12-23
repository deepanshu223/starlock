import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { counters, delta, addCounts, block, type CallRecord, type Counters } from "../contracts/stats.ts";
import type { ValidateFunction } from "ajv";
import { childEnvironment, type Config } from "../config/index.ts";
import type { Archive } from "../archive/index.ts";
import { canonical, hash, requestId, scopePattern, isObject, HubError, opsNames, parseExact, rejectUnsafeInteger, type Dict, type Entry } from "../contracts/index.ts";
import { classify } from "../errors/index.ts";
import { catalog as makeCatalog, find } from "../catalog/index.ts";
import type { Supervisor } from "../lifecycle/index.ts";
import { decode, fromEntry, originalView, roundedWarning, shape } from "../shaping/index.ts";
import { outputPath, writeOutput } from "./output.ts";
export function makeCalls(cfg: Config, archive: Archive, catalog: ReturnType<typeof makeCatalog<Supervisor>>, warn: (s: string) => void = () => { }) {
    const opts = { allErrors: true, strict: false, validateFormats: false, logger: false as const, addUsedSchema: false };
    const ajv = new Ajv(opts), ajv2020 = new Ajv2020(opts), validators = new Map<string, ValidateFunction | null>();
    const flights = new Map<string, Promise<{
        d: ReturnType<typeof decode>;
        entry?: Entry;
    }>>();
    const stats = { calls: 0, ok: 0, reused: 0, stored: 0, errors: 0 };
    const contexts = new Map<string, string>();
    const writes = new Map<string, number>();
    // After a write whose outcome is unknown, reads from that server are archived but not reused until this time,
    // so a check made before the write lands is never replayed after it lands.
    const uncertain = new Map<string, number>();
    // Kept in the archive, so a restart does not forget a write that may still land.
    try {
        for (const [server, until] of archive.unsettled())
            uncertain.set(server, until);
    }
    catch {
        warn("Could not read recorded uncertain writes");
    }
    function context(name: string, rotate = false) {
        let current = contexts.get(name);
        if (!current || rotate) {
            const s = cfg.servers[name]!;
            const fingerprint = hash(canonical([s, s.command ? childEnvironment(s, cfg) : null]));
            // External login stores and live OAuth tokens are not configuration values.
            const opaqueLogin = !!(s.oauth || s.auth_owner === "upstream" || s.auth_hint);
            current = archive.generation(name, fingerprint, rotate || opaqueLogin);
            contexts.set(name, current);
        }
        return current;
    }
    for (const name of Object.keys(cfg.servers)) context(name);
    const session = new Map<string, {
        server: string;
        tool: string;
        counts: Counters;
    }>();
    const lastCall = new Map<string, {
        at: string;
        ok: boolean;
        class: string | null;
    }>();
    async function execute(p: Dict, id: string, record: CallRecord): Promise<Dict> {
        stats.calls++;
        const warnings: string[] = [];
        let applied = false, stored: Entry | undefined;
        const meta: Dict = { op: "call_tool", request_id: id };
        try {
            if (typeof p.name !== "string")
                throw new HubError("bad_request", "call_tool requires a tool name");
            if ((opsNames as readonly string[]).includes(p.name))
                throw new HubError("bad_request", "Call " + p.name + " directly");
            const all = catalog(), e = all.get(p.name);
            if (!e)
                throw new HubError("unknown_tool", "Unknown backend tool: " + p.name, { hint: "Use hub_find_tools or list_tools", suggestions: find([...all.values()], p.name).slice(0, 5).map(x => x.name) });
            const server = e.server, name = server.name;
            record.server = name;
            record.tool = e.name;
            Object.assign(meta, { tool: e.name, label: e.label });
            let input: unknown = p.arguments ?? {};
            if (typeof input === "string") {
                try {
                    input = parseExact(input);
                    warnings.push("Pass arguments as an object");
                }
                catch {
                    throw new HubError("invalid_arguments", "arguments must be an object");
                }
            }
            if (!isObject(input))
                throw new HubError("bad_request", "arguments must be an object");
            rejectUnsafeInteger(input, "arguments");
            const args = { ...input }, options = { ...p }, properties = e.tool.inputSchema.properties;
            for (const k of ["format", "fresh", "scope", "output_file"]) {
                if (Object.hasOwn(args, k) && !(isObject(properties) && Object.hasOwn(properties, k))) {
                    if (options[k] !== undefined && options[k] !== args[k])
                        throw new HubError("bad_request", "Conflicting values for " + k);
                    options[k] = args[k];
                    delete args[k];
                    warnings.push("Pass " + k + " at the top level");
                }
            }
            const { scope, output_file, fresh = false, format = "auto" } = options;
            if (scope !== undefined && (typeof scope !== "string" || !scopePattern.test(scope)))
                throw new HubError("bad_request", "Invalid scope");
            const storedScope = typeof scope === "string" ? scope : null;
            if (typeof fresh !== "boolean" || (format !== "auto" && format !== "raw" && format !== "summary" && format !== "original"))
                throw new HubError("bad_request", "Use a boolean fresh and format auto, raw, original, or summary");
            if (output_file !== undefined && typeof output_file !== "string")
                throw new HubError("bad_request", "output_file must be a path string");
            const output = output_file !== undefined ? outputPath(output_file, cfg) : undefined;
            const schemaKey = hash(canonical(e.tool.inputSchema));
            if (!validators.has(schemaKey)) {
                try {
                    validators.set(schemaKey, (String(e.tool.inputSchema.$schema).includes("2020-12") ? ajv2020 : ajv).compile(e.tool.inputSchema));
                }
                catch {
                    validators.set(schemaKey, null);
                }
            }
            const validate = validators.get(schemaKey);
            if (validate && !validate(args))
                throw new HubError("invalid_arguments", ajv.errorsText(validate.errors), { hint: "Use hub_describe_tool to inspect parameters", schema: { required: e.required } });
            // Pin this invocation (and any late result) to its starting generation.
            // Overlapping reads can be archived but never reused, even after a crash.
            const generation = context(name, e.label === "write");
            const unsettled = Boolean(writes.get(name)) || (uncertain.get(name) ?? 0) > Date.now();
            const key = hash(canonical([generation, unsettled ? requestId() : "", name, e.tool.name, args, scope ?? ""]));
            const hit = e.label === "read" && !fresh && !["auth_required", "disabled"].includes(server.state) ? archive.reusable(key) : undefined;
            async function invoke() {
                let result;
                if (e!.label === "write") writes.set(name, (writes.get(name) ?? 0) + 1);
                try {
                    result = await server.call(e!.tool.name, args, e!.label);
                }
                catch (err) {
                    const failure = classify(err);
                    if (e!.label !== "read" || !["transport", "upstream_unavailable"].includes(failure.detail.class))
                        throw failure;
                    if (failure.detail.class === "upstream_unavailable")
                        await new Promise(r => setTimeout(r, 1000));
                    const still = catalog().get(e!.name);
                    if (!still || still.server !== server || still.label !== "read")
                        throw failure;
                    warnings.push("Retried read after a backend failure");
                    result = await server.call(e!.tool.name, args, still.label);
                }
                finally {
                    if (e!.label === "write") writes.set(name, writes.get(name)! - 1);
                }
                applied = e!.label === "write";
                const d = decode(result);
                let entry: Entry | undefined;
                if (scope !== undefined || output || d.size > cfg.hub.shaping.threshold_kb * 1024 || format === "summary" || format === "original") {
                    try {
                        entry = archive.store(key, name, e!.name, e!.label, storedScope, d.raw, d.format, d.original);
                        stats.stored++;
                        record.stored = true;
                    }
                    catch {
                        throw new HubError("hub_error", "Upstream succeeded but its response could not be stored");
                    }
                }
                return { d, entry };
            }
            let d;
            if (hit) {
                stored = hit;
                d = fromEntry(hit);
                stats.reused++;
                meta.reused = { age_s: Math.floor((Date.now() - Date.parse(hit.created_at)) / 1000), stored_at: hit.created_at };
            }
            else {
                const share = e.label === "read" && !fresh;
                let job = share ? flights.get(key) : undefined;
                if (!job) {
                    job = invoke();
                    if (share) {
                        flights.set(key, job);
                        void job.finally(() => flights.delete(key)).catch(() => { });
                    }
                }
                else
                    record.joined = true;
                const response = await job;
                d = response.d;
                stored = response.entry;
                if (!stored && (output || format === "summary" || format === "original")) {
                    stored = archive.store(key, name, e.name, e.label, scope ?? null, d.raw, d.format, d.original);
                    stats.stored++;
                    record.stored = true;
                }
            }
            if (format === "original") d = originalView(d);
            if (d.rounded) warnings.push(roundedWarning);
            const sh = shape(d, cfg, server.server, e.tool.name);
            let view = sh.render(output ? "summary" : format === "original" ? "raw" : format, { id: stored?.id });
            if (output) {
                let bytes: number;
                try {
                    bytes = writeOutput(output, d.raw, id, cfg);
                }
                catch {
                    throw new HubError("hub_error", "Could not write output file; response stored as entry " + stored!.id);
                }
                const preview = typeof view.data === "string" ? view.data : d.raw;
                view = { mode: "file", summarized: false, size_bytes: d.size, entry_id: stored!.id, file: { path: output, bytes, items: sh.count ?? null },
                    data: Buffer.from(preview).subarray(0, cfg.hub.shaping.summary_max_kb * 1024).toString(), ...(sh.count !== undefined ? { items: { total: sh.total, shown: sh.count, offset: 0 } } : {}), ...(Object.keys(sh.next).length ? { next: sh.next } : {}) };
            }
            stats.ok++;
            return { ok: true, ...meta, ...view, ...(warnings.length ? { warnings: [...warnings, ...(Array.isArray(view.warnings) ? view.warnings : [])] } : {}) };
        }
        catch (err) {
            stats.errors++;
            const failure = classify(err), error = failure.detail;
            // Once a write has reached the backend, only a refusal before it ran shows it did not run. Refusals are marked
            // where they happen (a 401 or 403 response, a bad-arguments or unknown-method error), never read from text:
            // a tool's own error reply can say anything, and a tool can save first and fail afterwards.
            if (meta.label === "write" && (applied || failure.sent && !failure.refused)) {
                Object.assign(error, { write_may_have_applied: true, retryable: "unknown", hint: "Check whether the write happened before retrying" });
                const until = Date.now() + Math.max(1, cfg.hub.archive.reuse_max_age_min) * 60000;
                uncertain.set(record.server, until);
                try {
                    archive.unsettle(record.server, until);
                }
                catch {
                    warn("Could not record an uncertain write; after a restart, reads from " + record.server + " may be reused before it lands");
                }
            }
            if (stored) {
                meta.entry_id = stored.id;
                error.hint = "Use hub_fetch with entry_id " + stored.id + " for the stored response";
            }
            return { ok: false, ...meta, error, ...(warnings.length ? { warnings } : {}) };
        }
    }
    async function call(p: Dict, id: string) {
        const record: CallRecord = { server: "", tool: "", at: 0, ok: false, error_class: "", reused: false, joined: false, stored: false, bytes_upstream: 0, bytes_returned: 0 };
        const env = await execute(p, id, record);
        record.at = Date.now();
        record.ok = env.ok === true;
        record.reused = Boolean(env.reused);
        record.error_class = isObject(env.error) ? String(env.error.class) : "";
        record.bytes_upstream = Number(env.size_bytes ?? 0);
        record.bytes_returned = Buffer.byteLength(JSON.stringify(env));
        if (record.server)
            lastCall.set(record.server, { at: new Date(record.at).toISOString(), ok: record.ok, class: record.error_class || null });
        const key = JSON.stringify([record.server, record.tool]);
        const r = session.get(key) ?? { server: record.server, tool: record.tool, counts: counters() };
        addCounts(r.counts, delta(record));
        session.set(key, r);
        try {
            archive.recordCall(record);
        }
        catch {
            warn("Could not persist call statistics");
        }
        return env;
    }
    return { call, stats, lastCall, invalidate: (name: string) => context(name, true), sinceStart: (server?: string) => block(session.values(), server) };
}
