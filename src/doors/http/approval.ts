import { isObject, type Dict } from "../../contracts/index.ts";

// The approval page: a person answers a backend's form here, in their own browser. Everything the backend sent is escaped.
export interface ApprovalPageView {
    id: string;
    token: string;
    server: string;
    tool: string;
    args: Dict;
    inputRequests: Record<string, { method: string; params?: Dict }>;
    state: "pending" | "working" | "done" | "declined" | "failed" | "stale";
    round: number;
    entry_id?: number;
    error?: { message: string; write_may_have_applied?: boolean };
    output?: { path: string };
    file?: { path: string };
}
const esc = (v: unknown) => String(v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const fieldName = (k: number, p: number) => "f" + k + "_" + p;
type Choice = { value: string; label: string };
function choices(p: Dict): Choice[] | undefined {
    if (Array.isArray(p.oneOf) || Array.isArray(p.anyOf))
        return ((p.oneOf ?? p.anyOf) as unknown[]).filter(isObject).map(o => ({ value: String(o.const), label: String(o.title ?? o.const) }));
    if (Array.isArray(p.enum)) {
        const names = Array.isArray(p.enumNames) ? p.enumNames : [];
        return p.enum.map((v, i) => ({ value: String(v), label: String(names[i] ?? v) }));
    }
}
function field(name: string, key: string, p: Dict, required: boolean) {
    const title = esc(p.title ?? key), help = typeof p.description === "string" ? '<p class="help">' + esc(p.description) + "</p>" : "";
    const req = required ? " required" : "", def = p.default;
    if (p.type === "array") {
        const opts = choices(isObject(p.items) ? p.items : {}) ?? [], chosen = Array.isArray(def) ? def.map(String) : [];
        return '<fieldset><legend>' + title + "</legend>" + help + opts.map(o => '<label class="choice"><input type="checkbox" name="' + name + '" value="' + esc(o.value) + '"'
            + (chosen.includes(o.value) ? " checked" : "") + "> " + esc(o.label) + "</label>").join("") + "</fieldset>";
    }
    const opts = choices(p);
    if (opts)
        return '<fieldset><legend>' + title + "</legend>" + help + opts.map((o, i) => '<label class="choice"><input type="radio" name="' + name + '" value="' + esc(o.value) + '"'
            + (String(def) === o.value ? " checked" : "") + (i === 0 ? req : "") + "> " + esc(o.label) + "</label>").join("") + "</fieldset>";
    if (p.type === "boolean")
        return '<label class="choice"><input type="checkbox" name="' + name + '" value="true"' + (def === true ? " checked" : "") + "> " + title + "</label>" + help;
    const type = p.type === "number" || p.type === "integer" ? "number" : ({ email: "email", uri: "url", date: "date", "date-time": "datetime-local" } as Dict)[String(p.format)] ?? "text";
    const attrs = (p.type === "integer" ? ' step="1"' : p.type === "number" ? ' step="any"' : "") + (typeof p.minimum === "number" ? ' min="' + p.minimum + '"' : "")
        + (typeof p.maximum === "number" ? ' max="' + p.maximum + '"' : "") + (typeof p.minLength === "number" ? ' minlength="' + p.minLength + '"' : "")
        + (typeof p.maxLength === "number" ? ' maxlength="' + p.maxLength + '"' : "") + (def !== undefined ? ' value="' + esc(def) + '"' : "");
    return '<label>' + title + '<input type="' + type + '" name="' + name + '"' + attrs + req + "></label>" + help;
}
function frame(nonce: string, title: string, body: string) {
    return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(title) + "</title>"
        + '<style nonce="' + nonce + '">body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#f6f7f9;color:#1d2330}main{max-width:40rem;margin:3rem auto;background:#fff;'
        + "border:1px solid #dde1e7;border-radius:12px;padding:2rem}h1{font-size:1.3rem;margin:.2rem 0 1rem}.who{color:#555;margin:0}.msg{font-size:1.05rem}"
        + "pre{background:#f1f3f6;padding:.75rem;border-radius:8px;overflow:auto;font-size:.85rem}label{display:block;margin:.6rem 0}label input:not([type=radio]):not([type=checkbox]){display:block;"
        + "width:100%;padding:.45rem;margin-top:.25rem;border:1px solid #c5cbd5;border-radius:6px;box-sizing:border-box}.choice{display:block;margin:.35rem 0}fieldset{border:1px solid #dde1e7;"
        + "border-radius:8px;margin:1rem 0}.help{color:#666;font-size:.9rem;margin:.1rem 0}.actions{display:flex;gap:.6rem;margin-top:1.5rem}button{padding:.55rem 1.1rem;border-radius:8px;"
        + "border:1px solid #c5cbd5;background:#fff;font:inherit;cursor:pointer}button[value=accept]{background:#1f5fd1;color:#fff;border-color:#1f5fd1}.note{color:#666;font-size:.9rem}"
        + ".error{background:#fdecec;border:1px solid #f3b7b7;padding:.6rem .8rem;border-radius:8px}.warn{background:#fff6e0;border:1px solid #f0d58c;padding:.6rem .8rem;border-radius:8px}"
        + "</style></head><body><main>" + body + "</main></body></html>";
}
export function renderApproval(v: ApprovalPageView, nonce: string, problem?: string) {
    const top = '<p class="who">Starlock Hub · <b>' + esc(v.server) + "</b> is asking</p><h1>" + esc(v.tool) + "</h1>";
    if (v.state === "done")
        return frame(nonce, "Done", top + "<p>Done. " + esc(v.server) + " completed this call once" + (v.entry_id ? ", and its result is stored as entry " + v.entry_id : "") + (v.file ? " and written to " + esc(v.file.path) : "") + ".</p>"
            + '<p class="note">The agent can fetch the result with approval_id ' + esc(v.id) + ". You can close this tab.</p>");
    if (v.state === "declined")
        return frame(nonce, "Declined", top + "<p>Declined. Your answer was sent to " + esc(v.server) + ", and the call did not go ahead.</p>"
            + (v.error ? '<p class="note">' + esc(v.server) + " replied: " + esc(v.error.message) + "</p>" : "") + '<p class="note">You can close this tab.</p>');
    if (v.state === "failed")
        return frame(nonce, "Failed", top + '<p class="error">You approved it, but the call failed: ' + esc(v.error?.message ?? "unknown error") + "</p>"
            + (v.error?.write_may_have_applied ? '<p class="warn">It may already have taken effect. Check ' + esc(v.server) + " before trying again.</p>" : ""));
    if (v.state === "stale")
        return frame(nonce, "No longer applies", top + "<p>This approval no longer applies. The configuration or sign-in of " + esc(v.server) + " changed after it asked, so no answer to this question was sent and the call did not run.</p>"
            + '<p class="note">Ask the agent to make the call again. You can close this tab.</p>');
    if (v.state === "working")
        return frame(nonce, "Running", top + "<p>Your answer was sent; the call is running. Refresh this page in a moment.</p>");
    const forms = Object.values(v.inputRequests).map((r, k) => {
        const params = r.params ?? {}, message = '<p class="msg">' + esc(params.message ?? "") + "</p>";
        if (params.mode === "url")
            return message + '<p>This step continues on a page outside Starlock:</p><p><code>' + esc(params.url) + "</code></p>"
                + '<p><a href="' + esc(params.url) + '" target="_blank" rel="noopener noreferrer">Open it in a new tab</a>, finish there, then choose Continue.</p>';
        const schema = isObject(params.requestedSchema) ? params.requestedSchema : {}, props = isObject(schema.properties) ? schema.properties : {};
        const required = Array.isArray(schema.required) ? schema.required : [];
        return message + Object.entries(props).map(([name, p], i) => field(fieldName(k, i), name, isObject(p) ? p : {}, required.includes(name))).join("");
    }).join("");
    const url = Object.values(v.inputRequests).some(r => r.params?.mode === "url");
    return frame(nonce, "Approve " + v.tool, top + (problem ? '<p class="error">' + esc(problem) + "</p>" : "")
        + '<form method="post" action="/approve/' + esc(v.id) + '"><input type="hidden" name="token" value="' + esc(v.token) + '"><input type="hidden" name="round" value="' + v.round + '">' + forms
        + "<details open><summary>Exactly what will be sent</summary><pre>" + esc(JSON.stringify(v.args, null, 2)) + "</pre></details>"
        + (v.output ? '<p class="note">If the call succeeds, Starlock also writes its result to ' + esc(v.output.path) + ".</p>" : "")
        + '<div class="actions"><button type="submit" name="action" value="accept">' + (url ? "Continue" : "Submit") + '</button><button type="submit" name="action" value="decline" formnovalidate>Decline</button>'
        + '<button type="submit" name="action" value="cancel" formnovalidate>Cancel</button></div></form>'
        + '<p class="note">Your answer goes to ' + esc(v.server) + " once, and only you see this form; the agent is told the outcome.</p>");
}
// The question the submitted page showed. Undefined when the form does not say.
export function shownRound(form: URLSearchParams) {
    const round = form.get("round") ?? "";
    return /^[1-9]\d{0,8}$/.test(round) ? Number(round) : undefined;
}
// Turns the submitted form back into one answer per request, typed by the backend's schema. The hub checks it further.
export function readApproval(v: ApprovalPageView, form: URLSearchParams) {
    const action = form.get("action"), answers: Dict = {};
    Object.entries(v.inputRequests).forEach(([key, r], k) => {
        if (action !== "accept" || r.params?.mode === "url") {
            answers[key] = { action: action ?? "cancel" };
            return;
        }
        const schema = isObject(r.params?.requestedSchema) ? r.params.requestedSchema : {}, props = isObject(schema.properties) ? schema.properties : {}, content: Dict = {};
        Object.entries(props).forEach(([name, raw], i) => {
            const p = isObject(raw) ? raw : {}, f = fieldName(k, i);
            if (p.type === "array")
                content[name] = form.getAll(f);
            else if (p.type === "boolean")
                content[name] = form.get(f) === "true";
            else if (form.get(f) !== null && form.get(f) !== "")
                content[name] = p.type === "number" || p.type === "integer" ? Number(form.get(f)) : form.get(f);
        });
        answers[key] = { action: "accept", content };
    });
    return answers;
}
export const pageMessage = (title: string, text: string, nonce: string) => frame(nonce, title, "<p>" + esc(text) + "</p>");
