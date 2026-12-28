import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { counters, delta, addCounts, block, type CallRecord, type Counters } from "../contracts/stats.ts";
import type { ValidateFunction } from "ajv";
import { childEnvironment, type Config } from "../config/index.ts";
import type { Archive } from "../archive/index.ts";
import { canonical, hash, requestId, scopePattern, isObject, HubError, opsNames, parseExact, rejectUnsafeInteger, inputRequired, type Asker, type Dict, type Entry } from "../contracts/index.ts";
import { classify } from "../errors/index.ts";
import { catalog as makeCatalog, find } from "../catalog/index.ts";
import type { Supervisor } from "../lifecycle/index.ts";
import { decode, fromEntry, originalView, roundedWarning, shape } from "../shaping/index.ts";
import { outputPath, saveOutput, type OutputFile } from "./output.ts";
import { makeApprovals, firstMessage, type ApprovalView } from "./approvals.ts";
export function makeCalls(cfg: Config, archive: Archive, catalog: ReturnType<typeof makeCatalog<Supervisor>>, warn: (s: string) => void = () => { }, info: (s: string, fields: Dict) => void = () => { }) {
    const opts = { allErrors: true, strict: false, validateFormats: false, logger: false as const, addUsedSchema: false };
    const ajv = new Ajv(opts), ajv2020 = new Ajv2020(opts), validators = new Map<string, ValidateFunction | null>();
    const flights = new Map<string, Promise<{
        d: ReturnType<typeof decode>;
        entry?: Entry;
        file?: OutputFile;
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
    // Reads from this server are not reused for a while: a write to it ended with an unknown outcome.
    function unsettle(server: string) {
        const until = Date.now() + Math.max(1, cfg.hub.archive.reuse_max_age_min) * 60000;
        uncertain.set(server, until);
        try {
            archive.unsettle(server, until);
        }
        catch {
            warn("Could not record an uncertain write; after a restart, reads from " + server + " may be reused before it lands");
        }
    }
    // Reads that start while a write is running are archived but never reused. Call the returned function when the write ends.
    function running(server: string) {
        writes.set(server, (writes.get(server) ?? 0) + 1);
        return () => void writes.set(server, writes.get(server)! - 1);
    }
    const fingerprint = (name: string) => { const s = cfg.servers[name]!; return hash(canonical([s, s.command ? childEnvironment(s, cfg) : null])); };
    const connection = (s: Supervisor) => fingerprint(s.name) + ":" + s.auth.signIns(s.name);
    const approvals = makeApprovals(cfg, archive, { writing: name => { context(name, true); return running(name); }, uncertain: unsettle, note: info, connection });
    function context(name: string, rotate = false) {
        let current = contexts.get(name);
        if (!current || rotate) {
            const s = cfg.servers[name]!;
            // External login stores and live OAuth tokens are not configuration values.
            const opaqueLogin = !!(s.oauth || s.auth_owner === "upstream" || s.auth_hint);
            current = archive.generation(name, fingerprint(name), rotate || opaqueLogin);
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
    // Shows the approval in the calling client's own dialog. Only an acceptance is acted on. A client can answer a form
    // without showing it to anyone (Codex does under its "never" approval policy), so a decline or cancel from a client
    // is not taken as the person's word: nothing is sent to the backend and the approval stays open on the page.
    // The page stays usable while the dialog is open: if it finished the call, that outcome is returned, and if it moved
    // the call on to another question, the dialog's answer is not used. Undefined means fall back to the page as usual.
    async function askInClient(asker: Asker, approval: string): Promise<{ after: ApprovalView } | { said: "decline" | "cancel" } | { changed: true } | undefined> {
        for (let round = 0; round < 5; round++) {
            const a = approvals.get(approval);
            if (!a)
                return undefined;
            if (a.state !== "pending")
                return { after: a };
            let answers: Record<string, unknown> | undefined;
            try {
                answers = await asker.ask(a.server, a.tool, a.inputRequests);
            }
            catch { }
            const now = approvals.get(approval);
            if (now && now.state !== "pending")
                return { after: now };
            if (now && now.round !== a.round) {
                info("answer from the client not used; the question had changed", { approval_id: approval, server: a.server, tool: a.tool, client: asker.client, round: a.round });
                return { changed: true };
            }
            if (!answers)
                return undefined;
            const said = Object.keys(a.inputRequests).map(k => { const r = answers[k]; return isObject(r) && typeof r.action === "string" ? r.action : ""; });
            if (said.some(s => s !== "accept")) {
                info("approval answered in the client without approving", { approval_id: approval, server: a.server, tool: a.tool, client: asker.client, actions: said });
                const refusal = said.find((s): s is "decline" | "cancel" => s === "decline" || s === "cancel");
                return refusal ? { said: refusal } : undefined;
            }
            let after;
            try {
                after = await approvals.answer(approval, answers, asker.client, a.round);
            }
            catch (e) {
                if (e instanceof HubError && e.detail.class === "bad_request")
                    return undefined;
                throw e;
            }
            if (after.state === "pending")
                continue;
            return { after };
        }
        return undefined;
    }
    async function execute(p: Dict, id: string, record: CallRecord, asker?: Asker): Promise<Dict> {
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
                let result, asked = "";
                // What the backend was asked under, noted as the request goes out.
                const sending = () => { asked = connection(server); };
                const ended = e!.label === "write" ? running(name) : undefined;
                try {
                    result = await server.call(e!.tool.name, args, e!.label, undefined, sending);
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
                    result = await server.call(e!.tool.name, args, still.label, undefined, sending);
                }
                finally {
                    ended?.();
                }
                // The backend wants a person's answer first; nothing has run yet.
                if (inputRequired(result)) {
                    const a = approvals.create(server, e!.tool.name, e!.name, args, e!.label, storedScope, result, asked, output ? { path: output, original: format === "original" } : undefined);
                    const answered = asker ? await askInClient(asker, a.id) : undefined;
                    if (answered && "after" in answered) {
                        const { after } = answered;
                        // A result that was stored before its file could not be written is still offered to the agent.
                        if (after.entry_id && (after.state === "done" || after.state === "failed"))
                            stored = archive.get(after.entry_id);
                        const problem = approvals.problem(after);
                        if (problem)
                            throw problem;
                        applied = e!.label === "write";
                        if (!stored)
                            throw new HubError("hub_error", "The approved result could not be read back");
                        stats.stored++;
                        record.stored = true;
                        return { d: fromEntry(stored), entry: stored, file: after.file };
                    }
                    const said = answered && "said" in answered ? answered.said : undefined;
                    throw new HubError("approval_required", answered && "changed" in answered
                        ? name + " has asked a new question about " + e!.name + " since " + asker!.client + " showed the first one, so that answer was not used. The current question is: " + firstMessage(a.inputRequests)
                        : said
                        ? asker!.client + " answered \"" + said + "\" when shown the approval for " + e!.name + ", so nothing ran and " + name + " was not told. If the user saw the prompt and chose that, stop here. If they saw no prompt, their client answered on its own; they can approve at approval_url instead"
                        : name + " needs your approval before " + e!.name + " runs: " + firstMessage(a.inputRequests), {
                        approval_id: a.id, approval_url: approvals.url(a.id), hint: "Ask the user to open approval_url and answer there. Then call hub_fetch with approval_id for the result" });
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
            let d, file: OutputFile | undefined;
            if (hit) {
                stored = hit;
                d = fromEntry(hit);
                stats.reused++;
                meta.reused = { age_s: Math.floor((Date.now() - Date.parse(hit.created_at)) / 1000), stored_at: hit.created_at };
            }
            else {
                // A call that writes a file is shared only with one writing the same file, which an approval then writes once.
                const share = e.label === "read" && !fresh, flight = output ? key + canonical([output, format === "original"]) : key;
                let job = share ? flights.get(flight) : undefined;
                if (!job) {
                    job = invoke();
                    if (share) {
                        flights.set(flight, job);
                        void job.finally(() => flights.delete(flight)).catch(() => { });
                    }
                }
                else
                    record.joined = true;
                const response = await job;
                d = response.d;
                stored = response.entry;
                file = response.file;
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
                file ??= saveOutput(output, d.raw, sh.count, id, stored!.id, cfg);
                const preview = typeof view.data === "string" ? view.data : d.raw;
                view = { mode: "file", summarized: false, size_bytes: d.size, entry_id: stored!.id, file,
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
                unsettle(record.server);
            }
            if (stored) {
                meta.entry_id = stored.id;
                error.hint = "Use hub_fetch with entry_id " + stored.id + " for the stored response";
            }
            return { ok: false, ...meta, error, ...(warnings.length ? { warnings } : {}) };
        }
    }
    async function call(p: Dict, id: string, asker?: Asker) {
        const record: CallRecord = { server: "", tool: "", at: 0, ok: false, error_class: "", reused: false, joined: false, stored: false, bytes_upstream: 0, bytes_returned: 0 };
        const env = await execute(p, id, record, asker);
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
    return { call, stats, lastCall, approvals, invalidate: (name: string) => context(name, true), sinceStart: (server?: string) => block(session.values(), server) };
}
