// A stdio MCP server that asks a person to approve actions the way Google's Workspace servers do (MCP 2026-07-28 input-required
// round trip). Hand-written JSON-RPC, so every byte is under the test's control. Every action it really performs is journaled.
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { createHmac } from "node:crypto";

const secret = "approval-fixture-secret", journal = process.env.JOURNAL;
const mac = s => createHmac("sha256", secret).update(s).digest("base64url");
const seal = o => { const s = Buffer.from(JSON.stringify(o)).toString("base64url"); return s + "." + mac(s); };
const unseal = t => { const [s, m] = String(t).split("."); return m && m === mac(s) ? JSON.parse(Buffer.from(s, "base64url").toString()) : undefined; };
const ro = { readOnlyHint: true }, obj = { type: "object", properties: { text: { type: "string" } } };
const tools = [
    { name: "send_message", description: "Send a message (needs approval)", inputSchema: obj },
    { name: "read_private", description: "Read private notes (needs approval)", inputSchema: obj, annotations: ro },
    { name: "two_step", description: "Needs two approvals", inputSchema: obj },
    { name: "plain", description: "Needs no approval", inputSchema: obj, annotations: ro },
    { name: "strict", description: "Always demands a capability", inputSchema: obj },
    { name: "read_name", description: "Read the saved name", inputSchema: obj, annotations: ro },
    { name: "rename", description: "Change the saved name (needs approval)", inputSchema: obj }
];
// An approved rename lands only after the next read_name has been answered, so a test can read while the write is running.
let saved = "old", landing;
const form = (message) => ({ approval_choice: { method: "elicitation/create", params: { mode: "form", message, requestedSchema: { type: "object",
    properties: { approval_choice: { type: "string", title: "Your decision", enum: ["ALLOW_ONCE", "DENY_ONCE"], enumNames: ["Allow once", "Deny"] } }, required: ["approval_choice"] } } } });
const out = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const text = t => ({ content: [{ type: "text", text: t }] });
function call(p, id) {
    const name = p.name, args = p.arguments ?? {};
    if (name === "plain") return { result: text("plain:" + (args.text ?? "")) };
    if (name === "read_name") return { result: text(saved) };
    if (name === "strict") return { error: { code: -32021, message: "Server requires the sampling capability for this request" } };
    if (!p._meta?.["io.modelcontextprotocol/clientCapabilities"]?.elicitation)
        return { error: { code: -32021, message: "Server requires the elicitation capability for this request", data: { requiredCapabilities: { elicitation: {} } } } };
    const need = name === "two_step" ? 2 : 1;
    let given = 0;
    if (p.requestState !== undefined) {
        const st = unseal(p.requestState);
        if (!st || st.tool !== name || JSON.stringify(st.args) !== JSON.stringify(args))
            return { error: { code: -32602, message: "requestState does not match this call" } };
        const a = p.inputResponses?.approval_choice;
        if (a?.action !== "accept" || a.content?.approval_choice !== "ALLOW_ONCE") {
            appendFileSync(journal, "refused " + name + ":" + (args.text ?? "") + "\n");
            return { result: { ...text("denied by user"), isError: true } };
        }
        given = st.given + 1;
    }
    if (given < need)
        return { result: { resultType: "input_required", inputRequests: form(given ? "Second confirmation: " + name : "Allow " + name + " with \"" + (args.text ?? "") + "\"?"),
            requestState: seal({ tool: name, args, given }) } };
    if (name === "rename") {
        appendFileSync(journal, "renaming:" + args.text + "\n");
        landing = () => { saved = args.text; appendFileSync(journal, "rename:" + args.text + "\n"); out({ id, result: { resultType: "complete", ...text("done:" + args.text) } }); };
        return undefined;
    }
    appendFileSync(journal, name + ":" + (args.text ?? "") + "\n");
    return { result: { resultType: "complete", ...text("done:" + (args.text ?? "")) } };
}
for await (const line of createInterface({ input: process.stdin })) {
    const m = JSON.parse(line);
    if (m.id === undefined) continue;
    if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "approval-fixture", version: "1" } } });
    else if (m.method === "ping") out({ id: m.id, result: {} });
    else if (m.method === "tools/list") out({ id: m.id, result: { tools } });
    else if (m.method === "tools/call") {
        const reply = call(m.params, m.id);
        if (reply) out({ id: m.id, ...reply });
        if (m.params.name === "read_name") { landing?.(); landing = undefined; }
    }
    else out({ id: m.id, error: { code: -32601, message: "Method not found" } });
}
