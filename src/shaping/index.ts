import { isObject, glob, HubError, hasUnsafeInteger, type Result, type Entry, type Dict } from "../contracts/index.ts";
import type { Config, ServerConfig } from "../config/index.ts";
import { isDeepStrictEqual } from "node:util";
export type Format = "auto" | "summary" | "raw" | "snippet";
export type Decoded = {
    raw: string;
    format: Entry["format"];
    value: unknown;
    size: number;
    original?: string;
    /** structuredContent held integers above 2^53, so the SDK may have rounded them, and no exact text copy is shown. */
    rounded?: boolean;
};
export const roundedWarning = "Integers above 9007199254740991 in structuredContent may have been rounded before the hub received them; a text copy in the original result, if any, is exact";
// Compare decimal values, allowing formatting differences such as 1.00e1 vs 10.
// The original spelling remains in raw even when the display value is safe.
function decimalKey(token: string) {
    const [mantissa, exp] = token.toLowerCase().split("e");
    const [whole, fraction = ""] = mantissa!.replace("-", "").split(".");
    const digits = (whole + fraction).replace(/^0+/, "");
    if (!digits) return "0";
    const significant = digits.replace(/0+$/, "");
    return (token.startsWith("-") ? "-" : "") + significant + "e" + (Number(exp ?? 0) - fraction.length + digits.length - significant.length);
}
function parsePayload(text: string): unknown {
    return JSON.parse(text, (_key, v: unknown, ctx?: { source?: string }) => {
        if (typeof v === "number" && (!Number.isFinite(v) || Object.is(v,-0) || Number.isInteger(v) && !Number.isSafeInteger(v)
            || !ctx?.source || ctx.source !== String(v) && decimalKey(ctx.source) !== decimalKey(String(v))))
            throw new Error("Keep original numeric text");
        return v;
    });
}
const plainText = (c: Result["content"][number]) => c.type === "text" && typeof c.text === "string" && Object.keys(c).every(k => k === "type" || k === "text") ? c.text : undefined;
// The payload as text, when the plain text blocks carry all of it. Otherwise undefined, and nothing is dropped.
function payloadText(r: Result): { text: string; string?: true } | undefined {
    const structured = r.structuredContent, texts: string[] = [];
    for (const c of r.content) {
        const text = plainText(c);
        if (text === undefined) return;
        texts.push(text);
    }
    const parsed = texts.map((text): unknown => { try { return JSON.parse(text); } catch { return undefined; } });
    const same = (i: number, v: unknown) => texts[i] === v || parsed[i] !== undefined && isDeepStrictEqual(parsed[i], v);
    // Python servers wrap a non-object return as {result: value}; their text is the bare value, or one block per list item.
    const value = isObject(structured) && Object.keys(structured).length === 1 ? structured.result : undefined;
    // When the structured copy says the value is a string, it stays a string, even if its text looks like JSON ("123").
    if (texts.length === 1 && typeof value === "string" && texts[0] === value)
        return { text: value, string: true };
    if (texts.length === 1 && (structured === undefined || same(0, structured) || value !== undefined && same(0, value)))
        return { text: texts[0]! };
    if (texts.length && Array.isArray(value) && value.length === texts.length && value.every((v, i) => same(i, v)))
        return { text: "[" + texts.map((text, i) => value[i] === text ? JSON.stringify(text) : text).join(",") + "]" };
    if (structured === undefined && texts.length > 1 && parsed.every(isObject))
        return { text: "[" + texts.join(",") + "]" };
}
export function decode(r: Result, original = JSON.stringify(r)): Decoded {
    let raw = original, value: unknown = r, format: Entry["format"] = "mcp_result";
    const payload = payloadText(r), text = payload?.text;
    if (payload?.string) {
        raw = value = payload.text; format = "text";
    } else if (text !== undefined) {
        raw = text;
        try { value = parsePayload(text); format = "json"; }
        catch { value = text; format = "text"; } // Preserve text, including unsafe JSON.
    } else if (!r.content.length && r.structuredContent !== undefined) {
        value = r.structuredContent; raw = JSON.stringify(value); format = "json";
    } else if (r.structuredContent === undefined) {
        value = r.content; raw = JSON.stringify(value); format = "mcp_content";
    }
    const rounded = text === undefined && hasUnsafeInteger(r.structuredContent);
    return { raw, value, format, original, size: Buffer.byteLength(raw), ...(rounded ? { rounded } : {}) };
}
export function fromEntry(e: Entry): Decoded {
    if (e.original != null) return decode(JSON.parse(e.original), e.original);
    return { raw: e.raw, format: e.format, value: e.format === "text" ? e.raw : JSON.parse(e.raw), size: e.size_bytes };
}
export function originalView(d: Decoded): Decoded {
    if (d.original === undefined)
        throw new HubError("not_found", "This legacy entry contains only the saved payload; fetch view:raw");
    const value = JSON.parse(d.original) as Result, rounded = hasUnsafeInteger(value.structuredContent);
    return { original: d.original, raw: d.original, value, size: Buffer.byteLength(d.original), format: "mcp_result", ...(rounded ? { rounded } : {}) };
}
const csv = (v: string) => /[",\r\n]/.test(v) ? '"' + v.replaceAll('"', '""') + '"' : v;
function csvRows(text: string) {
    const first = text.split("\n", 1)[0] ?? "", delim = first.includes("\t") ? "\t" : ",";
    if (!first.includes(delim))
        return;
    const rows: string[][] = [];
    const sourceRows: string[] = [];
    let start = 0;
    let row: string[] = [], cell = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (c === '"') {
            if (quoted && text[i + 1] === '"') {
                cell += '"';
                i++;
            }
            else
                quoted = !quoted;
        }
        else if (!quoted && c === delim) {
            row.push(cell);
            cell = "";
        }
        else if (!quoted && (c === "\n" || c === "\r")) {
            if (c === "\r" && text[i + 1] === "\n")
                i++;
            row.push(cell);
            rows.push(row);
            sourceRows.push(text.slice(start, i + 1));
            start = i + 1;
            row = [];
            cell = "";
        }
        else
            cell += c;
    }
    if (quoted)
        return;
    if (start < text.length) {
        row.push(cell);
        rows.push(row);
        sourceRows.push(text.slice(start));
    }
    const header = rows.shift();
    if (!header || !rows.length || rows.filter(r => r.length === header.length).length < rows.length * .8)
        return;
    return { header: sourceRows.shift()!, rows: sourceRows, values: rows.map(r => Object.fromEntries(header.map((k, i) => [k || "col_" + i, r[i] ?? ""]))) };
}
function byteSlice(text: string, start: number, limit: number) {
    const b = Buffer.from(text);
    if (start >= b.length && start !== 0)
        throw new HubError("bad_request", "Offset is beyond the response");
    while (start < b.length && (b[start]! & 192) === 128)
        start++;
    let end = Math.min(b.length, start + limit);
    while (end > start && end < b.length && (b[end]! & 192) === 128)
        end--;
    if (end === start && start < b.length)
        throw new HubError("bad_request", "max_bytes is too small for the next UTF-8 character");
    return { text: b.subarray(start, end).toString(), end };
}
function pathValue(value: unknown, path: string) { return path.split(".").reduce<unknown>((v, k) => isObject(v) ? v[k] : undefined, value); }
function sliced(value: unknown, path: (string | number)[], rows: unknown[]): unknown {
    if (!path.length)
        return rows;
    const [first, ...rest] = path, k = first!;
    if (Array.isArray(value)) {
        const copy = value.slice();
        copy[Number(k)] = sliced(value[Number(k)], rest, rows);
        return copy;
    }
    if (isObject(value))
        return { ...value, [k]: sliced(value[k], rest, rows) };
    return value;
}
export function shape(d: Decoded, cfg: Config, s: ServerConfig | undefined, tool: string) {
    const limits = cfg.hub.shaping, hs = [limits.hints, s?.shaping, ...Object.entries(limits.hints.tools ?? {}).filter(([p]) => glob(p, tool)).map(([, h]) => h),
        ...Object.entries(s?.shaping.tools ?? {}).filter(([p]) => glob(p, tool)).map(([, h]) => h)].filter(v => v !== undefined);
    function hints(key: "priority_fields" | "exclude_fields" | "noise_fields" | "merge_objects" | "display_keys" | "cursor_fields" | "wrapper_keys", defaults: string[]) {
        let result = defaults;
        for (const h of hs) {
            const next = h[key] ?? [], remove = new Set(next.filter(x => x.startsWith("!")).map(x => x.slice(1)));
            result = [...new Set([...next.filter(x => !x.startsWith("!")), ...result])].filter(x => !remove.has(x));
        }
        return result;
    }
    const priority = hints("priority_fields", ["id", "key", "number", "title", "name", "summary", "subject", "status", "state", "updated*", "created*"]);
    const display = hints("display_keys", ["displayName", "name", "login", "title", "key", "value", "text", "emailAddress", "id"]);
    const merge = hints("merge_objects", ["fields"]), exclude = hints("exclude_fields", []), noise = hints("noise_fields", ["self", "expand", "_links", "avatar*", "node_id"]);
    const cursors = hints("cursor_fields", ["next_cursor", "nextCursor", "cursor", "nextPageToken", "next_page_token", "response_metadata.next_cursor"]);
    let list: unknown[] | undefined, path: (string | number)[] = [], best = 0;
    function find(v: unknown, p: (string | number)[], depth: number) {
        if (depth > 6)
            return;
        if (Array.isArray(v)) {
            if (v.length && (v.every(x => !Array.isArray(x) && !isObject(x)) || v.filter(isObject).length >= .8 * v.length)) {
                const bytes = Buffer.byteLength(JSON.stringify(v));
                if (bytes > best) {
                    best = bytes;
                    list = v;
                    path = p;
                }
            }
            return;
        }
        if (isObject(v))
            for (const [k, x] of Object.entries(v))
                if (typeof x === "object" && x !== null)
                    find(x, [...p, k], depth + 1);
    }
    let textRows: string[] | undefined, header = "";
    if (d.format === "json") {
        find(d.value, [], 0);
        if (best < .3 * d.size)
            list = undefined;
    }
    else if (d.format === "text") {
        const lines = d.raw.trim().split(/\r?\n/);
        if (lines.length > 1 && lines[0]?.trim().startsWith("{")) {
            try {
                const parsed = lines.map(parsePayload);
                if (parsed.every(isObject)) {
                    list = parsed;
                    textRows = d.raw.match(/[^\n]*\n|[^\n]+$/g) ?? [];
                    if (textRows.length !== list.length) {
                        list = undefined;
                        textRows = undefined;
                    }
                }
            }
            catch { }
        }
        if (!list) {
            const table = csvRows(d.raw);
            if (table) {
                list = table.values;
                textRows = table.rows;
                header = table.header;
            }
        }
    }
    const parent = path.slice(0, -1).reduce<unknown>((v, k) => isObject(v) || Array.isArray(v) ? (v as Dict)[k] : undefined, d.value);
    const next: Dict = {};
    for (const v of [d.value, parent]) {
        if (!isObject(v) || v.has_more === false || v.hasMore === false || v.hasNextPage === false)
            continue;
        for (const k of cursors) {
            const cursor = pathValue(v, k);
            if ((typeof cursor === "string" && cursor) || typeof cursor === "number") {
                next.cursor = String(cursor);
                next.cursor_field = k;
                break;
            }
        }
        if (next.cursor)
            break;
    }
    const count = list?.length, total = [parent, d.value].flatMap(v => isObject(v) ? [v.total, v.totalCount, v.total_count, v.count] : []).find(v => typeof v === "number" && v >= (count ?? 0)) ?? count;
    function valueCell(v: unknown): string {
        if (v == null)
            return "";
        if (Array.isArray(v))
            return v.slice(0, 3).map(valueCell).join(";") + (v.length > 3 ? ";…" : "");
        if (isObject(v)) {
            for (const k of display)
                if (v[k] != null && typeof v[k] !== "object")
                    return String(v[k]);
            return "";
        }
        return String(v);
    }
    function row(v: unknown): Dict {
        if (!isObject(v))
            return { value: v };
        const base = { ...v };
        for (const k of merge) {
            if (isObject(base[k])) {
                const children = base[k];
                delete base[k];
                for (const [c, x] of Object.entries(children))
                    base[Object.hasOwn(base, c) ? k + "." + c : c] = x;
            }
        }
        const flat: Dict = Object.create(null);
        for (const [k, x] of Object.entries(base)) {
            if (isObject(x) && !valueCell(x)) {
                for (const [c, y] of Object.entries(x))
                    flat[k + "." + c] = valueCell(y);
            }
            else
                flat[k] = valueCell(x);
        }
        return flat;
    }
    function summary(offset: number, limit: number, id?: number) {
        const budget = limits.summary_max_kb * 1024, suffix = id ? "\nfull: hub_fetch entry_id=" + id + " view=raw" : "";
        const ref = "[link in full response]", openUrl = /https?:\/\/[^\s"'<>\\]*$/i;
        const isLink = (s: string) => /^https?:\/\/\S+$/i.test(s);
        // A cell that is a link stays whole. Any other long cell shows where it was cut.
        function cell(s: string) {
            const chars = [...s.slice(0, 200)];
            if (isLink(s) || chars.length <= 80) return s;
            // Long IDs often differ only at the end.
            if (/^[\x21-\x7e]+$/.test(s) && !/https?:\/\//i.test(s)) return s.slice(0, 50) + "…" + s.slice(-29);
            const head = chars.slice(0, 79).join("");
            return (/[^\s"'<>\\]/.test(chars[79]!) ? head.replace(openUrl, ref) : head) + "…";
        }
        function excerpt(s: string) {
            const bytes = budget - Buffer.byteLength(suffix);
            if (Buffer.byteLength(s) <= bytes) return s + suffix;
            const prefix = byteSlice(s, 0, bytes - Buffer.byteLength(ref)).text;
            // A cutoff inside a URL must never leave a plausible citation.
            return prefix.replace(openUrl, ref) + suffix;
        }
        if (!list) {
            const tree = isObject(d.value) ? Object.entries(d.value).map(([k, v]) => k + ": " + (Array.isArray(v) ? "array[" + v.length + "]" : typeof v)).join("\n") :
                d.raw.match(/^#{1,6}\s+.+$/gm)?.join("\n") ?? "";
            const text = "[record " + d.size + " bytes]\n" + tree + "\n--- excerpt ---\n" + d.raw;
            return { mode: "outline", summarized: true, data: excerpt(text) };
        }
        if (offset >= list.length && offset !== 0)
            throw new HubError("bad_request", "Item offset is beyond the list");
        const sample = list.slice(0, 1000).map(row);
        const fields = [...new Set(sample.flatMap(r => Object.keys(r)))];
        const rank = (k: string) => { const i = priority.findIndex(p => glob(p, k)); return i < 0 ? Infinity : i; };
        const scores = new Map(fields.map(k => { const vals = sample.map(r => String(r[k] ?? "")).filter(Boolean); return [k, new Set(vals).size / (1 + vals.reduce((n, v) => n + v.length, 0) / Math.max(1, vals.length) / 40)]; }));
        const links = new Set(fields.filter(k => sample.some(r => isLink(String(r[k] ?? "").trim()))));
        const cols = fields.filter(k => !exclude.some(p => glob(p, k)) && (rank(k) !== Infinity || !noise.some(p => glob(p, k)))).sort((a, b) => rank(a) - rank(b) || Number(links.has(b)) - Number(links.has(a)) || (scores.get(b) ?? 0) - (scores.get(a) ?? 0)).slice(0, limits.max_columns);
        const lines: string[] = [];
        let data = "";
        for (const v of list.slice(offset, offset + limit)) {
            const r = row(v), cells = cols.map(k => String(r[k] ?? "").replace(/\s+/g, " ").trim());
            const line = cells.map(s => csv(cell(s))).join(",");
            const head = "[" + list.length + " items, showing " + (offset + 1) + "-" + (offset + lines.length + 1) + "]{" + cols.map(csv).join(",") + "}";
            const candidate = head + "\n" + [...lines, line].join("\n") + suffix;
            if (Buffer.byteLength(candidate) > budget) {
                if (!lines.length) {
                    data = excerpt(head + "\n" + cells.map(s => csv(isLink(s) ? ref : cell(s))).join(","));
                    lines.push(line);
                }
                break;
            }
            lines.push(line);
            data = candidate;
        }
        return { mode: "summary", summarized: true, data, items: { total, shown: lines.length, offset }, ...(offset + lines.length < list.length ? { next: { ...next, offset: offset + lines.length } } : {}) };
    }
    function render(format: Format, opts: {
        fetch?: boolean;
        offset?: number;
        limit?: number;
        max_bytes?: number;
        query?: string;
        id?: number;
    } = {}): Dict {
        const offset = opts.offset ?? 0, limit = opts.limit ?? Number.MAX_SAFE_INTEGER;
        const base: Dict = { size_bytes: d.size, ...(opts.id ? { entry_id: opts.id } : {}), ...(Object.keys(next).length ? { next } : {}) };
        if (format === "snippet") {
            if (!opts.query?.trim())
                throw new HubError("bad_request", "A snippet needs a query");
            const terms = [...new Set(opts.query.trim().split(/\s+/u))].map(t => new RegExp(t.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"), "giu"));
            const windows: {
                item: number | null;
                text: string;
            }[] = [];
            let matches = 0;
            function collect(unit: string, item: number | null) {
                const ranges: {
                    start: number;
                    end: number;
                }[] = [];
                for (const term of terms)
                    for (const found of unit.matchAll(term)) {
                        matches++;
                        if (windows.length < 5)
                            ranges.push({ start: Math.max(0, found.index - 300), end: Math.min(unit.length, found.index + found[0].length + 300) });
                    }
                ranges.sort((a, b) => a.start - b.start);
                for (let i = 0; i < ranges.length && windows.length < 5;) {
                    const { start, end: first } = ranges[i++]!;
                    let end = first;
                    while (i < ranges.length && ranges[i]!.start <= end)
                        end = Math.max(end, ranges[i++]!.end);
                    windows.push({ item, text: (start ? "…" : "") + unit.slice(start, end) + (end < unit.length ? "…" : "") });
                }
            }
            if (list)
                list.forEach((v, i) => collect(textRows?.[i] ?? JSON.stringify(v), i));
            else
                collect(d.raw, null);
            const data = { query: opts.query, matches, windows };
            while (windows.length && Buffer.byteLength(JSON.stringify(data)) > limits.summary_max_kb * 1024)
                windows.pop();
            if (Buffer.byteLength(JSON.stringify(data)) > limits.summary_max_kb * 1024)
                throw new HubError("bad_request", "Snippet query exceeds the response budget");
            return { size_bytes: d.size, ...(opts.id ? { entry_id: opts.id } : {}), mode: "snippet", summarized: false, data, ...(!matches ? { warnings: ["No matching text"] } : {}) };
        }
        const reduce = format === "summary" || format === "auto" && d.size > (list ? limits.threshold_kb : limits.single_record_max_kb) * 1024;
        if (reduce) {
            const compressed = summary(offset, limit, opts.id);
            if (Buffer.byteLength(compressed.data) < d.size)
                return { ...base, ...compressed };
            if (format === "summary")
                base.warnings = ["summary not smaller than raw; returned raw"];
        }
        const cap = opts.fetch ? Math.min(opts.max_bytes ?? limits.page_kb * 1024, limits.fetch_max_kb * 1024) : limits.raw_max_kb * 1024;
        if (d.size <= cap && !offset && (list?.length ?? 0) <= limit)
            return { ...base, mode: "raw", summarized: false, data_format: d.format, data: d.value };
        if (textRows) {
            const headerBytes = Buffer.byteLength(header), hard = Math.min(limits.raw_max_kb, limits.fetch_max_kb) * 1024;
            if (textRows.every(r => headerBytes + Buffer.byteLength(r) <= hard)) {
                if (offset >= textRows.length)
                    throw new HubError("bad_request", "Row offset is beyond the table");
                let bytes = headerBytes, k = 0;
                while (offset + k < textRows.length && k < limit) {
                    const n = Buffer.byteLength(textRows[offset + k]!);
                    if (k && bytes + n > cap)
                        break;
                    bytes += n;
                    k++;
                }
                return { ...base, mode: "raw", summarized: false, data_format: "text", data: header + textRows.slice(offset, offset + k).join(""),
                    items: { total, shown: k, offset }, truncated: true, next: { ...next, ...(offset + k < textRows.length ? { offset: offset + k } : {}) } };
            }
        }
        if (list && d.format === "json") {
            // Keep one paging unit for the whole entry, including when a later item is larger than a page.
            const hard = Math.min(limits.raw_max_kb, limits.fetch_max_kb) * 1024;
            const wrapper = Buffer.byteLength(JSON.stringify(sliced(d.value, path, [])));
            if (list.every(v => wrapper + Buffer.byteLength(JSON.stringify(v)) <= hard)) {
                if (offset >= list.length)
                    throw new HubError("bad_request", "Item offset is beyond the list");
                let k = 0, bytes = wrapper;
                for (let i = offset; i < list.length && k < limit; i++) {
                    const n = Buffer.byteLength(JSON.stringify(list[i])) + (k ? 1 : 0);
                    if (k && bytes + n > cap)
                        break;
                    bytes += n;
                    k++;
                }
                return { ...base, mode: "raw", data_format: "json", summarized: false, data: sliced(d.value, path, list.slice(offset, offset + k)), items: { total, shown: k, offset },
                    truncated: true, next: { ...next, ...(offset + k < list.length ? { offset: offset + k } : {}) } };
            }
        }
        const page = byteSlice(d.raw, offset, cap);
        return { ...base, mode: "raw", data_format: "text", summarized: false, data: page.text, truncated: true,
            next: { ...next, ...(page.end < d.size ? { offset: page.end } : {}) } };
    }
    const safeRender: typeof render = (format, opts = {}) => {
        try {
            return render(format, opts);
        }
        catch (error) {
            if (error instanceof HubError)
                throw error;
            const cap = (opts.fetch ? limits.page_kb : limits.raw_max_kb) * 1024;
            const page = byteSlice(d.raw, opts.offset ?? 0, Math.min(cap, opts.max_bytes ?? cap));
            return { mode: "raw", data_format: "text", summarized: false, size_bytes: d.size, data: page.text,
                ...(opts.id ? { entry_id: opts.id } : {}), ...(page.end < d.size ? { truncated: true, next: { offset: page.end } } : {}),
                warnings: ["Shaping failed; returned raw text"] };
        }
    };
    return { render: safeRender, next, count, total };
}
