import { z } from "zod";
import { scopePattern, isObject, HubError, requestId, rejectUnsafeInteger, type Asker, type Dict } from "../contracts/index.ts";
import { classify } from "../errors/index.ts";
import { type Config, type ServerConfig, loadConfig } from "../config/index.ts";
import { brief, find, type Catalog } from "../catalog/index.ts";
import type { Supervisor } from "../lifecycle/index.ts";
import type { Archive } from "../archive/index.ts";
import type { makeCalls } from "../calls/index.ts";
import { fromEntry, originalView, roundedWarning, shape } from "../shaping/index.ts";
const str = z.string().min(1), pos = z.int().positive(), off = z.int().nonnegative(), scope = z.string().regex(scopePattern);
const shapes = {
    call_tool: z.strictObject({ name: str, arguments: z.union([z.record(z.string(), z.unknown()), z.string()]).optional(), fresh: z.boolean().optional(), format: z.enum(["auto", "raw", "summary", "original"]).optional(), scope: scope.optional(), output_file: str.optional() }),
    hub_find_tools: z.strictObject({ query: str, limit: pos.max(50).optional(), server: str.optional() }),
    list_tools: z.strictObject({ prefix: z.string().optional(), include_unavailable: z.boolean().optional(), offset: off.optional() }),
    hub_describe_tool: z.strictObject({ name: str }),
    hub_search: z.strictObject({ query: z.string().optional(), scope: scope.optional(), tool: str.optional(), mode: z.enum(["bm25", "substring"]).optional(), since_hours: z.number().positive().max(87600).optional(), limit: pos.max(100).optional() }),
    hub_fetch: z.strictObject({ entry_id: pos.optional(), approval_id: str.optional(), tool: str.optional(), view: z.enum(["auto", "raw", "summary", "original", "snippet"]).optional(), query: z.string().optional(), offset: off.optional(), limit: pos.optional(), max_bytes: pos.optional() }),
    hub_status: z.strictObject({ server: str.optional(), verbose: z.boolean().optional() }),
    hub_reconnect: z.strictObject({ server: str, reload: z.boolean().optional() })
};
const descriptions: Record<keyof typeof shapes, string> = {
    call_tool: "Call a backend tool by its exact <server>__<tool> name. Find it with hub_find_tools; inspect parameters with hub_describe_tool. Pass only tool parameters inside arguments. Large responses include an entry_id for hub_fetch. fresh:true skips reuse of a recent read. raw gives the payload (exact text for unsafe numbers; a result object for mixed structured content). original returns the SDK result with ordered blocks. output_file writes the full selected payload or original.",
    hub_find_tools: "Search backend tool names and descriptions by keyword. Returns brief matches and unavailable servers.",
    list_tools: "List servers, or supply a qualified-name prefix to list tools. Pass next.offset to see the next page.",
    hub_describe_tool: "Get the full input schema, required arguments, and read/write label of an exact backend tool name.",
    hub_search: "Search previously stored responses. Omit query to list recent entries; restrict by scope, tool name or age.",
    hub_fetch: "Read a stored response by entry_id, latest tool name, or approval_id (the result of a call a person approved). Choose raw (payload), original (complete SDK result for new entries), summary, auto, or snippet with a query. For pages, pass next.offset back unchanged.",
    hub_status: "Show hub and backend health, tool counts and sign-in instructions. Pass server for one connection.",
    hub_reconnect: "Reconnect one backend and verify the connection. reload:true rereads its configuration and environment."
};
const outputSchema = { type: "object" as const, properties: { ok: { type: "boolean" }, op: { type: "string" }, request_id: { type: "string" } }, required: ["ok", "op", "request_id"] };
export const advertised = Object.entries(shapes).map(([name, s]) => {
    const { $schema, ...inputSchema } = z.toJSONSchema(s);
    return { name, description: descriptions[name as keyof typeof shapes], inputSchema: { ...inputSchema, type: "object" as const }, outputSchema,
        annotations: { readOnlyHint: name !== "call_tool" && name !== "hub_reconnect" } };
});
export function operations(cfg: Config, servers: Map<string, Supervisor>, catalog: Catalog, archive: Archive, calls: ReturnType<typeof makeCalls>, version: string) {
    const start = Date.now(), reloads = new Map<string, Promise<void>>();
    const historyCache = new Map<string, {
        at: number;
        value: ReturnType<Archive["history"]>;
    }>();
    function history(server?: string) { let cached = historyCache.get(server ?? ""); if (!cached || Date.now() - cached.at >= 10000) {
        cached = { value: archive.history(server), at: Date.now() };
        historyCache.set(server ?? "", cached);
    } return cached.value; }
    function server(n: string) {
        const s = servers.get(n);
        if (!s)
            throw new HubError("bad_request", "Unknown configured server: " + n, { hint: "Use hub_status to list servers" });
        return s;
    }
    function status(s: Supervisor, detail: boolean) {
        const auth = s.auth.status(s.name);
        const tools = [...catalog().values()].filter(e => e.server === s).length;
        const last = calls.lastCall.get(s.name) ?? null;
        const failed_tools = Object.fromEntries(s.failedTools);
        const failing = Object.keys(failed_tools).length > 0;
        return { last_call: last, failing, server: s.name, state: s.state, tools, available: s.state === "ready" ? tools : 0, name_conflicts: catalog.conflicts(s.name), auth_state: auth.state, ...(s.last_error ? { last_error: s.last_error } : {}),
            ...(s.next_retry_at ? { next_retry_at: s.next_retry_at } : {}), ...(s.state === "auth_required" || Object.values(failed_tools).includes("auth_required") || (auth.owner === "hub" && ["expired", "missing", "invalid", "refresh_failing"].includes(auth.state)) ? s.auth.fields(s.name) : {}),
            ...(detail ? { auth, failed_tools, last_ok_at: s.last_ok_at, restarts: s.restarts } : {}), ...(s.server.disabled_reason ? { reason: s.server.disabled_reason } : {}) };
    }
    return async (name: string, input: unknown, ctx: { asker?: Asker } = {}): Promise<Dict> => {
        const id = requestId(), meta = { op: Object.hasOwn(shapes, name) ? name : "call_tool", request_id: id };
        try {
            const args = input ?? {};
            rejectUnsafeInteger(args);
            let data: unknown, next: Dict | undefined, warnings: string[] = [];
            const notes = (n?: string) => [...servers.values()].filter(s => s.state !== "ready" && (!n || s.name === n)).map(s => status(s, false));
            switch (name) {
                case "call_tool": return await calls.call(shapes.call_tool.parse(args), id, ctx.asker);
                case "hub_find_tools": {
                    const p = shapes.hub_find_tools.parse(args);
                    if (p.server)
                        server(p.server);
                    const matches = find([...catalog().values()].filter(e => !p.server || e.server.name === p.server), p.query);
                    data = { tools: matches.slice(0, p.limit ?? cfg.hub.discovery.find_limit).map(brief), total_matches: matches.length, not_ready: notes(p.server) };
                    if (!matches.length)
                        warnings.push("No tools match this query; use list_tools to browse by server");
                    break;
                }
                case "list_tools": {
                    const p = shapes.list_tools.parse(args);
                    if (!p.prefix) {
                        data = { tools: [], servers: [...servers.values()].map(s => ({ ...status(s, false), prefix: s.server.prefix === true ? s.name + "__" : s.server.prefix || "" })), not_ready: notes() };
                        break;
                    }
                    const rows = [...catalog().values()].filter(e => e.name.toLowerCase().startsWith(p.prefix!.toLowerCase()) && (p.include_unavailable === true || (p.include_unavailable === false ? e.available : e.server.state !== "disabled"))).sort((a, b) => a.name.localeCompare(b.name));
                    const offset = p.offset ?? 0, page = [];
                    let size = 2;
                    for (const e of rows.slice(offset)) {
                        const item = brief(e), n = Buffer.byteLength(JSON.stringify(item)) + 1;
                        if (page.length && (page.length >= 100 || size + n > 16384))
                            break;
                        page.push(item);
                        size += n;
                    }
                    data = { tools: page, not_ready: notes() };
                    if (offset + page.length < rows.length)
                        next = { offset: offset + page.length };
                    break;
                }
                case "hub_describe_tool": {
                    const p = shapes.hub_describe_tool.parse(args), e = catalog().get(p.name);
                    if (!e)
                        throw new HubError("unknown_tool", "Unknown backend tool: " + p.name, { hint: "Use hub_find_tools" });
                    data = { ...brief(e), server: e.server.name, upstream_name: e.tool.name, description: e.tool.description ?? "", input_schema: e.tool.inputSchema, server_state: e.server.state, example: Object.fromEntries(e.required.map(k => [k, "<" + k + ">"])) };
                    break;
                }
                case "hub_search": {
                    const p = shapes.hub_search.parse(args);
                    const { warnings: notes, ...result } = await archive.search(p);
                    warnings.push(...notes);
                    data = result;
                    break;
                }
                case "hub_fetch": {
                    const p = shapes.hub_fetch.parse(args);
                    if (!p.entry_id && !p.tool && !p.approval_id)
                        throw new HubError("bad_request", "Provide entry_id, tool or approval_id");
                    let approved: number | undefined;
                    if (p.approval_id) {
                        const a = calls.approvals.get(p.approval_id);
                        if (!a)
                            throw new HubError("not_found", "No such approval", { hint: "Approvals expire after hub.approvals.timeout_s and when the hub restarts. A finished one's result stays in the archive; use hub_search" });
                        if (a.state === "pending" || a.state === "working")
                            throw new HubError("approval_pending", a.state === "pending" ? "Waiting for the user to answer the approval" : "The approved call is running",
                                { approval_id: a.id, approval_url: calls.approvals.url(a.id), retryable: "yes", hint: "Ask the user to answer at approval_url, then fetch again" });
                        if (a.state === "failed")
                            return { ok: false, ...meta, tool: a.tool, label: a.label, error: { ...a.error!, approval_id: a.id } };
                        if (a.state === "declined")
                            throw new HubError("approval_declined", "The user declined" + (a.error ? "; " + a.server + " replied: " + a.error.message : ""), { approval_id: a.id });
                        approved = a.entry_id;
                    }
                    const e = approved ? archive.get(approved) : p.entry_id ? archive.get(p.entry_id) : archive.latest(p.tool!);
                    if (!e)
                        throw new HubError("not_found", "No unexpired stored response matches", { hint: "Use hub_search to list entries" });
                    if (p.tool && e.tool !== p.tool)
                        throw new HubError("bad_request", "Entry " + e.id + " belongs to " + e.tool);
                    const decoded = p.view === "original" ? originalView(fromEntry(e)) : fromEntry(e);
                    if (decoded.rounded)
                        warnings.push(roundedWarning);
                    const view = shape(decoded, cfg, cfg.servers[e.server], catalog().get(e.tool)?.tool.name ?? e.tool).render(p.view === "original" ? "raw" : p.view ?? "auto", { ...p, id: e.id, fetch: true });
                    const all = [...warnings, ...(Array.isArray(view.warnings) ? view.warnings : [])];
                    return { ok: true, ...meta, tool: e.tool, label: e.label, ...view, ...(all.length ? { warnings: all } : {}) };
                }
                case "hub_status": {
                    const p = shapes.hub_status.parse(args);
                    const since = calls.sinceStart(p.server);
                    let persisted: ReturnType<typeof history> | {
                        last_24h: null;
                        all_time: null;
                        all_time_from: null;
                    } | undefined;
                    let info: ReturnType<Archive["stats"]> | null = null;
                    try {
                        info = archive.stats();
                        if (p.verbose || p.server)
                            persisted = history(p.server);
                    }
                    catch {
                        warnings.push("Archive statistics unavailable");
                        persisted = { last_24h: null, all_time: null, all_time_from: null };
                    }
                    const waiting = calls.approvals.list().map(a => ({ approval_id: a.id, server: a.server, tool: a.tool, approval_url: calls.approvals.url(a.id), expires_at: new Date(a.expires).toISOString() }));
                    data = { hub: { name: "starlock", version, port: cfg.hub.server.port, uptime_s: Math.floor((Date.now() - start) / 1000) }, approvals: { pending: waiting },
                        servers: (p.server ? [server(p.server)] : [...servers.values()]).map(s => status(s, Boolean(p.verbose || p.server))), stats: { ...calls.stats, since_start: p.verbose || p.server ? since : since.totals, ...persisted }, archive: info };
                    break;
                }
                case "hub_reconnect": {
                    const p = shapes.hub_reconnect.parse(args), s = server(p.server);
                    if (p.reload) {
                        let pending = reloads.get(s.name);
                        if (!pending) {
                            const fresh = loadConfig(cfg.file), updated = fresh.servers[s.name];
                            if (!updated)
                                throw new HubError("bad_request", "Server no longer in config; restart the hub");
                            // Tool-name ownership across all servers is settled at startup, so a new prefix needs a restart.
                            const prefix = (x: ServerConfig) => x.prefix === true ? s.name + "__" : x.prefix || "";
                            if (prefix(updated) !== prefix(cfg.servers[s.name]!))
                                throw new HubError("bad_request", "Changing a server's tool prefix needs a restart, so every server's tool names are checked again", { hint: "Restart the hub to apply the new prefix" });
                            calls.invalidate(s.name);
                            pending = s.reload(() => { s.log.registerConfig(fresh); cfg.servers[s.name] = updated; calls.invalidate(s.name); });
                            reloads.set(s.name, pending);
                            void pending.finally(() => reloads.delete(s.name)).catch(() => { });
                        }
                        await pending;
                    }
                    else {
                        calls.invalidate(s.name);
                        await s.connect(true);
                    }
                    if (s.state !== "ready")
                        throw new HubError(s.state === "auth_required" ? "auth_required" : "unavailable", s.name + " is " + s.state, { server: s.name, server_state: s.state, ...(s.state === "auth_required" ? s.auth.fields(s.name) : {}) });
                    data = { server: s.name, state: s.state, tools: status(s, false).tools };
                    break;
                }
                default: throw new HubError("unknown_tool", "Unknown hub tool: " + name, { hint: "Call backend tools through call_tool" });
            }
            return { ok: true, ...meta, data, ...(next ? { next } : {}), ...(warnings.length ? { warnings } : {}) };
        }
        catch (e) {
            const error = e instanceof z.ZodError ? new HubError("bad_request", e.issues.map(i => i.path.join(".") + ": " + i.message).join("; ")) : classify(e);
            return { ok: false, ...meta, error: error.detail };
        }
    };
}
