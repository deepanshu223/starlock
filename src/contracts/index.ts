import { createHash, randomBytes } from "node:crypto";
export type Label = "read" | "write";
export type State = "connecting" | "ready" | "reconnecting" | "backoff" | "auth_required" | "disabled" | "stopped";
export type ErrorClass = "bad_request" | "unknown_tool" | "invalid_arguments" | "unavailable" | "auth_required" | "transport" | "timeout" | "upstream_unavailable" | "upstream_error" | "not_found" | "hub_error";
export type Failure = {
    class: ErrorClass;
    message: string;
    retryable: "yes" | "no" | "unknown";
    hint?: string;
    write_may_have_applied?: boolean;
    auth_url?: string;
    auth_owner?: string;
    server?: string;
    server_state?: State;
    suggestions?: string[];
    schema?: object;
};
export class HubError extends Error {
    readonly detail: Failure;
    /** The request had reached the backend when this failed. Never serialized. */
    sent = false;
    /** The backend tool answered with its own error result. Never serialized. */
    answered = false;
    /** The backend rejected the request before running it: a 401 or 403 response, or a JSON-RPC bad-arguments or
     * unknown-method error. Set only where that happens, never inferred from message text. Never serialized. */
    refused = false;
    constructor(kind: ErrorClass, message: string, fields: Partial<Failure> = {}) {
        super(message);
        this.detail = { class: kind, message: message.replace(/\s+/g, " ").slice(0, 300), retryable: "no", ...fields };
    }
}
export type Dict = Record<string, unknown>;
export const isObject = (v: unknown): v is Dict => typeof v === "object" && v !== null && !Array.isArray(v);
// A JSON number above 2^53 loses digits when parsed. While a request is parsed, such an integer is replaced
// by this marker and its original digits, so the hub can refuse the request instead of sending a changed value.
const unsafeMark = "\u0000starlock:unsafe-integer:";
export function parseExact(text: string): unknown {
    return JSON.parse(text, (_key, v: unknown, ctx?: { source?: string }) =>
        typeof v === "number" && Number.isInteger(v) && !Number.isSafeInteger(v) ? unsafeMark + (ctx?.source ?? String(v)) : v);
}
export function unsafeInteger(v: unknown, path = ""): { path: string; digits: string } | undefined {
    if (typeof v === "string")
        return v.startsWith(unsafeMark) ? { path: path || "value", digits: v.slice(unsafeMark.length) } : undefined;
    const entries: [string | number, unknown][] = Array.isArray(v) ? [...v.entries()] : isObject(v) ? Object.entries(v) : [];
    for (const [k, x] of entries) {
        const found = unsafeInteger(x, typeof k === "number" ? path + "[" + k + "]" : path ? path + "." + k : k);
        if (found)
            return found;
    }
}
export function rejectUnsafeInteger(v: unknown, path?: string) {
    const found = unsafeInteger(v, path);
    if (found)
        throw new HubError("bad_request", found.path + " is the integer " + found.digits + ", too large for a JSON number to carry exactly; the backend would receive a different number", { hint: "Pass it as a string if the tool accepts one" });
}
export const hasUnsafeInteger = (v: unknown): boolean => typeof v === "number" ? Number.isInteger(v) && !Number.isSafeInteger(v) :
    Array.isArray(v) ? v.some(hasUnsafeInteger) : isObject(v) && Object.values(v).some(hasUnsafeInteger);
export function canonical(value: unknown): string {
    return JSON.stringify(value, (_key, v) => isObject(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const requestId = () => randomBytes(8).toString("hex");
export const scopePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export function glob(pattern: string, value: string) {
    return new RegExp("^" + pattern.split("*").map(s => s.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&")).join(".*") + "$", "s").test(value);
}
export interface Tool {
    name: string;
    description?: string;
    inputSchema: Dict;
    annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
    };
}
export interface Result {
    content: {
        type: string;
        [k: string]: unknown;
    }[];
    structuredContent?: unknown;
    isError?: boolean;
}
export type Entry = {
    id: number;
    server: string;
    tool: string;
    label: Label;
    scope: string | null;
    raw: string;
    format: "json" | "text" | "mcp_content" | "mcp_result";
    original?: string | null;
    created_at: string;
    expires_at: string;
    size_bytes: number;
};
export const opsNames = ["call_tool", "hub_find_tools", "list_tools", "hub_describe_tool", "hub_search", "hub_fetch", "hub_status", "hub_reconnect"] as const;
