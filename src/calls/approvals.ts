import { randomBytes } from "node:crypto";
import { HubError, canonical, hash, requestId, inputRequired, isObject, type Dict, type Failure, type Label, type Result } from "../contracts/index.ts";
import type { Config } from "../config/index.ts";
import type { Archive } from "../archive/index.ts";
import type { Supervisor } from "../lifecycle/index.ts";
import { classify } from "../errors/index.ts";
import { decode, originalView, shape } from "../shaping/index.ts";
import { saveOutput, type Output, type OutputFile } from "./output.ts";

// A backend may answer a call with "input required": a form a person must answer before the tool runs (MCP 2026-07-28).
// Each one becomes a pending approval. A person answers it in their client's dialog or on the hub's approval page;
// never the agent's model. The answer is used once: the hub retries the same call a single time.
// An approval means one thing: this backend configuration and sign-in, this tool and arguments, this question. Once
// answered, its ID follows the call through to its outcome.
export type InputRequest = { method: string; params?: Dict };
export type ElicitAnswer = { action: "accept" | "decline" | "cancel"; content?: Dict };
export type ApprovalState = "pending" | "working" | "done" | "declined" | "failed" | "stale";
export interface Approval {
    id: string;
    /** Anti-forgery token for the approval page; replaced on every new form. */
    token: string;
    server: string;
    tool: string;
    upstream: string;
    label: Label;
    scope: string | null;
    args: Dict;
    requestState?: string;
    inputRequests: Record<string, InputRequest>;
    state: ApprovalState;
    created: number;
    expires: number;
    /** How many forms this call has asked so far. */
    round: number;
    entry_id?: number;
    error?: Failure;
    /** Where the call asked for its result to be written, and the file once it is. */
    output?: Output;
    file?: OutputFile;
    /** The configuration and sign-in the backend asked under. */
    connection: string;
    sup: Supervisor;
}
export type ApprovalView = Omit<Approval, "sup" | "connection">;
const actions = ["accept", "decline", "cancel"];
const bad = (message: string) => new HubError("bad_request", message);

export function firstMessage(requests: Record<string, InputRequest>) {
    for (const r of Object.values(requests))
        if (typeof r.params?.message === "string" && r.params.message.trim())
            return r.params.message.trim();
    return "approval requested";
}

// Checks a person's answers against the forms the backend sent, and keeps only declared fields.
export function checkAnswers(requests: Record<string, InputRequest>, answers: unknown): Record<string, ElicitAnswer> {
    if (!isObject(answers))
        throw bad("Answers must be an object keyed by form");
    const out: Record<string, ElicitAnswer> = {};
    for (const [key, request] of Object.entries(requests)) {
        const a = answers[key];
        if (!isObject(a) || typeof a.action !== "string" || !actions.includes(a.action))
            throw bad("Missing answer for " + key);
        if (a.action !== "accept" || request.params?.mode === "url") {
            out[key] = { action: a.action as ElicitAnswer["action"] };
            continue;
        }
        const schema = isObject(request.params?.requestedSchema) ? request.params.requestedSchema : {};
        const props = isObject(schema.properties) ? schema.properties : {};
        const required = Array.isArray(schema.required) ? schema.required : [];
        const content = isObject(a.content) ? a.content : {}, clean: Dict = {};
        for (const [name, raw] of Object.entries(props)) {
            const p = isObject(raw) ? raw : {}, title = typeof p.title === "string" ? p.title : name, v = content[name];
            if (v === undefined || v === "" || Array.isArray(v) && !v.length && p.type !== "array") {
                if (required.includes(name))
                    throw bad(title + " is required");
                continue;
            }
            const choices = (x: Dict) => Array.isArray(x.enum) ? x.enum : Array.isArray(x.oneOf) ? x.oneOf.map(o => isObject(o) ? o.const : undefined)
                : Array.isArray(x.anyOf) ? x.anyOf.map(o => isObject(o) ? o.const : undefined) : undefined;
            if (p.type === "boolean") {
                if (typeof v !== "boolean")
                    throw bad(title + " must be true or false");
            }
            else if (p.type === "number" || p.type === "integer") {
                if (typeof v !== "number" || !Number.isFinite(v) || p.type === "integer" && !Number.isInteger(v))
                    throw bad(title + " must be " + (p.type === "integer" ? "a whole number" : "a number"));
                if (typeof p.minimum === "number" && v < p.minimum || typeof p.maximum === "number" && v > p.maximum)
                    throw bad(title + " is out of range");
            }
            else if (p.type === "array") {
                const items = isObject(p.items) ? p.items : {}, allowed = choices(items);
                if (!Array.isArray(v) || v.some(x => typeof x !== "string" || allowed && !allowed.includes(x)))
                    throw bad(title + " has an unknown choice");
                if (typeof p.minItems === "number" && v.length < p.minItems || typeof p.maxItems === "number" && v.length > p.maxItems)
                    throw bad(title + " needs a different number of choices");
            }
            else {
                const allowed = choices(p);
                if (typeof v !== "string" || allowed && !allowed.includes(v))
                    throw bad(title + " has an unknown choice");
                if (typeof p.minLength === "number" && v.length < p.minLength || typeof p.maxLength === "number" && v.length > p.maxLength)
                    throw bad(title + " has the wrong length");
            }
            clean[name] = v;
        }
        out[key] = { action: "accept", content: clean };
    }
    return out;
}

export function makeApprovals(cfg: Config, archive: Archive, hooks: { /** An approved write begins; the returned function ends it. */ writing(server: string): () => void; uncertain(server: string): void; note(msg: string, fields: Dict): void;
    /** Identifies a server's configuration and sign-in; the same across reconnects and token refreshes. */ connection(sup: Supervisor): string }) {
    const pending = new Map<string, Approval>();
    const life = () => cfg.hub.approvals.timeout_s * 1000;
    // A finished approval stays readable long enough for the agent to fetch its outcome.
    const keep = () => Math.max(life(), 3600000);
    const { host, port } = cfg.hub.server;
    const base = "http://" + (host === "::1" ? "[::1]" : host) + ":" + port;
    const token = () => randomBytes(24).toString("base64url");
    function supported(requests: unknown): requests is Record<string, InputRequest> {
        if (!isObject(requests) || !Object.keys(requests).length)
            return false;
        for (const r of Object.values(requests)) {
            if (!isObject(r) || r.method !== "elicitation/create")
                return false;
            const mode = isObject(r.params) ? r.params.mode ?? "form" : "form";
            if (mode !== "form" && mode !== "url")
                return false;
        }
        return true;
    }
    const moved = (a: Approval) => hooks.connection(a.sup) !== a.connection;
    // Ends an approval asked under a configuration or sign-in that has since been replaced. No answer to it is sent.
    function retire(a: Approval) {
        Object.assign(a, { state: "stale", expires: Date.now() + keep() });
        hooks.note("approval no longer applies", { approval_id: a.id, server: a.server, tool: a.tool });
    }
    function get(id: string) {
        const a = pending.get(id);
        // The deadline is for the person's answer. A call that is running keeps its ID until it ends.
        if (a && a.state !== "working" && Date.now() > a.expires) {
            pending.delete(id);
            return undefined;
        }
        if (a?.state === "pending" && moved(a))
            retire(a);
        return a;
    }
    const view = (a: Approval): ApprovalView => { const { sup, connection, ...rest } = a; void sup; void connection; return rest; };
    return {
        url: (id: string) => base + "/approve/" + id,
        create(sup: Supervisor, upstream: string, tool: string, args: Dict, label: Label, scope: string | null, result: Result, connection: string, output?: Output): Approval {
            if (!supported(result.inputRequests))
                throw new HubError("upstream_error", sup.name + " asked for input Starlock cannot collect (only forms and links a person answers are supported)");
            const id = randomBytes(16).toString("hex"), now = Date.now();
            const a: Approval = { id, token: token(), server: sup.name, tool, upstream, label, scope, args, requestState: result.requestState, inputRequests: result.inputRequests,
                state: "pending", created: now, expires: now + life(), round: 1, output, connection, sup };
            pending.set(id, a);
            hooks.note("approval requested", { approval_id: id, server: sup.name, tool });
            return a;
        },
        get: (id: string) => { const a = get(id); return a && view(a); },
        list: () => [...pending.keys()].map(get).filter((a): a is Approval => a?.state === "pending").map(view),
        /** Why an approval has no result to give, as the error an agent gets. Undefined once it is done. */
        problem(a: ApprovalView): HubError | undefined {
            const link = { approval_id: a.id, approval_url: base + "/approve/" + a.id, retryable: "yes" as const };
            switch (a.state) {
                case "pending": return new HubError("approval_pending", "Waiting for the user to answer the approval", { ...link, hint: "Ask the user to answer at approval_url, then fetch again" });
                case "working": return new HubError("approval_pending", "The approved call is running", { ...link, hint: "Fetch again in a moment. Do not call the tool again" });
                case "failed": return new HubError(a.error!.class, a.error!.message, { ...a.error, approval_id: a.id });
                case "declined": return new HubError("approval_declined", "The user declined" + (a.error ? "; " + a.server + " replied: " + a.error.message : ""), { approval_id: a.id });
                case "stale": return new HubError("approval_stale", "This approval no longer applies: the configuration or sign-in of " + a.server + " changed after it asked. No answer to this question was sent, and the call did not run",
                    { approval_id: a.id, retryable: "yes", hint: "Call " + a.tool + " again. If " + a.server + " still needs approval, the user is asked again" });
            }
        },
        // Uses the person's answer once: the same call, retried a single time with the server's state. An answer given to
        // an earlier question is refused when its round is passed.
        async answer(id: string, answers: unknown, via = "page", round?: number): Promise<ApprovalView> {
            const a = get(id);
            if (!a)
                throw new HubError("not_found", "This approval has expired or does not exist", { hint: "Approvals expire after hub.approvals.timeout_s and when the hub restarts" });
            if (a.state === "stale")
                return view(a);
            if (a.state !== "pending")
                throw bad("This approval was already answered");
            if (round !== undefined && round !== a.round)
                throw bad(a.server + " has asked a new question since; answer the current one");
            const responses = checkAnswers(a.inputRequests, answers);
            a.state = "working";
            const accepted = Object.values(responses).some(r => r.action === "accept"), write = a.label === "write" && accepted;
            let applied = false;
            try {
                const ended = write ? hooks.writing(a.server) : undefined;
                let result;
                try {
                    result = await a.sup.call(a.upstream, a.args, a.label, { ...(a.requestState !== undefined ? { requestState: a.requestState } : {}), inputResponses: responses }, () => {
                        // Checked only now: the call may have waited for a reload that replaced the configuration.
                        if (moved(a))
                            throw new HubError("approval_stale", "The configuration or sign-in changed");
                    });
                }
                finally {
                    ended?.();
                }
                if (inputRequired(result)) {
                    if (!supported(result.inputRequests))
                        throw new HubError("upstream_error", a.server + " asked for input Starlock cannot collect");
                    Object.assign(a, { inputRequests: result.inputRequests, requestState: result.requestState, state: "pending", token: token(), round: a.round + 1, expires: Date.now() + life() });
                    hooks.note("approval answered", { approval_id: id, server: a.server, tool: a.tool, via, actions: Object.values(responses).map(r => r.action), state: "pending", round: a.round });
                    return view(a);
                }
                applied = write;
                const d = decode(result);
                let entry;
                try {
                    // Never reused as a cached read: it answered one approved call.
                    entry = archive.store(hash(canonical([requestId(), a.server, a.upstream])), a.server, a.tool, a.label, a.scope, d.raw, d.format, d.original);
                }
                catch {
                    throw new HubError("hub_error", "Upstream succeeded but its response could not be stored");
                }
                a.entry_id = entry.id;
                if (a.output && accepted) {
                    const out = a.output.original ? originalView(d) : d;
                    a.file = saveOutput(a.output.path, out.raw, shape(out, cfg, a.sup.server, a.upstream).count, a.id, entry.id, cfg);
                }
                a.state = accepted ? "done" : "declined";
            }
            catch (err) {
                const failure = classify(err), error = { ...failure.detail };
                if (!applied && !failure.sent && moved(a)) {
                    retire(a);
                    return view(a);
                }
                if (!accepted)
                    a.state = "declined";
                else {
                    a.state = "failed";
                    if (write && (applied || failure.sent && !failure.refused)) {
                        Object.assign(error, { write_may_have_applied: true, retryable: "unknown", hint: "Check whether the write happened before retrying" });
                        hooks.uncertain(a.server);
                    }
                    if (a.entry_id)
                        error.hint = "Use hub_fetch with entry_id " + a.entry_id + " for the stored response";
                }
                a.error = error;
            }
            a.expires = Date.now() + keep();
            hooks.note("approval answered", { approval_id: id, server: a.server, tool: a.tool, via, actions: Object.values(responses).map(r => r.action), state: a.state });
            return view(a);
        }
    };
}
export type Approvals = ReturnType<typeof makeApprovals>;
