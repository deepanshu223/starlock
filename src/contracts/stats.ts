export interface CallRecord {
    server: string;
    tool: string;
    ok: boolean;
    error_class: string;
    reused: boolean;
    joined: boolean;
    stored: boolean;
    bytes_upstream: number;
    bytes_returned: number;
    at: number;
}
export function counters() {
    return { calls: 0, ok: 0, reused: 0, joined: 0, stored: 0, bytes_upstream: 0, bytes_returned: 0, bytes_saved: 0, errors_by_class: {} as Record<string, number> };
}
export type Counters = ReturnType<typeof counters>;
export function delta(r: CallRecord): Counters {
    return { calls: 1, ok: +r.ok, reused: +r.reused, joined: +r.joined, stored: +r.stored, bytes_upstream: r.bytes_upstream, bytes_returned: r.bytes_returned,
        bytes_saved: r.ok ? r.bytes_upstream - r.bytes_returned : 0, errors_by_class: r.ok ? {} : { [r.error_class]: 1 } };
}
export function addCounts(a: Counters, b: Counters) {
    for (const k of ["calls", "ok", "reused", "joined", "stored", "bytes_upstream", "bytes_returned", "bytes_saved"] as const)
        a[k] += b[k];
    for (const [k, n] of Object.entries(b.errors_by_class))
        a.errors_by_class[k] = (a.errors_by_class[k] ?? 0) + n;
}
export function block(rows: Iterable<{
    server: string;
    tool: string;
    counts: Counters;
}>, only?: string) {
    const totals = counters(), servers: Record<string, Counters> = Object.create(null), tools = [];
    for (const r of rows) {
        if (only && only !== r.server)
            continue;
        addCounts(totals, r.counts);
        if (r.server)
            addCounts(servers[r.server] ??= counters(), r.counts);
        if (r.tool)
            tools.push({ server: r.server, tool: r.tool, ...r.counts });
    }
    return { totals, servers, tools: tools.sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool)).slice(0, 20) };
}
