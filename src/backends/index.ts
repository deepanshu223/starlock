import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { serializeMessage, ReadBuffer } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { CallToolResultSchema, ListToolsResultSchema, McpError, SUPPORTED_PROTOCOL_VERSIONS, isJSONRPCErrorResponse, isJSONRPCResultResponse, type JSONRPCMessage, type Result } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { childEnvironment, type Config, type ServerConfig } from "../config/index.ts";
import { HubError, clientCapabilities, isObject, requestId } from "../contracts/index.ts";
import { version } from "../runtime/index.ts";
class ChildTransport implements Transport {
    onmessage?: (msg: JSONRPCMessage) => void;
    onclose?: () => void;
    onerror?: (e: Error) => void;
    child?: ChildProcessWithoutNullStreams;
    exited?: Promise<void>;
    closing?: Promise<void>;
    private ownsGroup = false;
    closeBudget?: number;
    jobFailure?: string;
    readonly own: (f: () => void) => () => void;
    readonly stderrLine: (s: string) => void;
    readonly cfg: Config;
    readonly s: ServerConfig;
    constructor(cfg: Config, s: ServerConfig, own: (f: () => void) => () => void, stderrLine: (s: string) => void) { this.cfg = cfg; this.s = s; this.own = own; this.stderrLine = stderrLine; }
    force() {
        const c = this.child;
        if (!c?.pid)
            return;
        if (this.ownsGroup) {
            try {
                process.kill(-c.pid, "SIGKILL");
            }
            catch (e) {
                if ((e as NodeJS.ErrnoException).code !== "ESRCH")
                    throw e;
            }
        }
        else if (c.exitCode === null && c.signalCode === null)
            c.kill("SIGKILL");
    }
    async start() {
        const env = childEnvironment(this.s, this.cfg);
        let command = this.s.command!, args = this.s.args;
        // npm's Windows shims need a shell. Run its JS entry directly so arguments stay literal.
        if (process.platform === "win32" && /^(npm|npx)(\.cmd)?$/i.test(command)) {
            const name = command.toLowerCase().startsWith("npx") ? "npx" : "npm";
            const cli = join(dirname(process.execPath), "node_modules", "npm", "bin", name + "-cli.js");
            if (existsSync(cli)) {
                args = [cli, ...args];
                command = process.execPath;
            }
        }
        if (process.platform === "win32") {
            const quote = (arg: string) => '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
            let key = "STARLOCK_JOB_LAUNCH";
            const keys = Object.keys(env);
            while (keys.some(k => k.toUpperCase() === key))
                key += "_";
            env[key] = JSON.stringify({ commandLine: [command, ...args].map(quote).join(" "), parent: process.pid, keys });
            command = fileURLToPath(new URL("../../bin/windows-job.exe", import.meta.url));
            args = [key];
        }
        const child = spawn(command, args, { cwd: this.s.cwd, env, stdio: "pipe", shell: false, windowsHide: true, detached: process.platform !== "win32" });
        this.child = child;
        const release = this.own(() => this.force());
        this.exited = new Promise(resolve => child.once("close", () => { release(); resolve(); this.onclose?.(); }));
        child.once("spawn", () => { this.ownsGroup = process.platform !== "win32"; });
        child.once("exit", () => {
            if (this.ownsGroup && child.pid) {
                this.ownsGroup = false;
                try {
                    process.kill(-child.pid, "SIGKILL");
                }
                catch (e) {
                    if ((e as NodeJS.ErrnoException).code !== "ESRCH")
                        this.onerror?.(e as Error);
                }
            }
        });
        child.on("error", err => this.onerror?.(err));
        child.stdin.on("error", err => this.onerror?.(err));
        let pending = "", oversized = false;
        const endLine = () => {
            const line = oversized ? "[oversized stderr line omitted]" : pending.replace(/\r$/, "");
            this.stderrLine(line);
            if (process.platform === "win32" && line.startsWith("Cannot start the Windows backend job:"))
                this.jobFailure = line;
            pending = ""; oversized = false;
        };
        child.stderr.setEncoding("utf8").on("data", (s: string) => {
            const lines = s.split("\n");
            for (const [i, part] of lines.entries()) {
                if (!oversized) {
                    if (Buffer.byteLength(pending) + Buffer.byteLength(part) > 4096) {
                        oversized = true;
                        pending = "";
                    }
                    else
                        pending += part;
                }
                if (i < lines.length - 1)
                    endLine();
            }
        }).on("end", () => { if (pending || oversized)
            endLine(); });
        const buffer = new ReadBuffer({ maxBufferSize: 64 * 1024 * 1024 });
        child.stdout.on("data", (bytes: Buffer) => {
            try {
                buffer.append(bytes);
            }
            catch (e) {
                this.onerror?.(e as Error);
                void this.close();
                return;
            }
            for (;;) {
                try {
                    const msg = buffer.readMessage();
                    if (!msg)
                        break;
                    this.onmessage?.(msg);
                }
                catch (e) {
                    this.onerror?.(e as Error);
                }
            }
        });
        try { await once(child, "spawn"); }
        catch (e) {
            if (process.platform !== "win32") throw e;
            throw new HubError("transport", "Cannot launch packaged windows-job.exe (" + (e as NodeJS.ErrnoException).code + "). Check the installed helper and host application policy.");
        }
    }
    async send(msg: JSONRPCMessage) {
        if (!this.child || !this.child.stdin.writable)
            throw new Error("Backend pipe is closed");
        await new Promise<void>((resolve, reject) => this.child!.stdin.write(serializeMessage(msg), e => e ? reject(e) : resolve()));
    }
    close() { return this.closing ??= this.finish(); }
    private async finish() {
        const c = this.child;
        if (!c?.pid)
            return;
        const pid = c.pid, budget = this.closeBudget ?? this.cfg.hub.lifecycle.close_timeout_s * 1000;
        const wait = (ms: number) => new Promise<void>(r => { const t = setTimeout(r, ms); this.exited?.then(() => { clearTimeout(t); r(); }); });
        c.stdin.end();
        if (process.platform === "win32") {
            await wait(budget / 2);
            if (c.exitCode === null && c.signalCode === null)
                this.force();
        }
        else if (this.ownsGroup) {
            const signal = (s: NodeJS.Signals) => {
                try {
                    process.kill(-pid, s);
                }
                catch (e) {
                    if ((e as NodeJS.ErrnoException).code !== "ESRCH")
                        throw e;
                }
            };
            signal("SIGTERM");
            await wait(budget / 2);
            if (this.ownsGroup)
                signal("SIGKILL");
        }
        await wait(budget / 2);
    }
}
const clientInfo = { name: "starlock", version };
const protocol = "2026-07-28";
const statelessMeta = { ...clientCapabilities, "io.modelcontextprotocol/protocolVersion": protocol,
    "io.modelcontextprotocol/clientInfo": clientInfo };

function encodeToolName(value: string) {
    return /[^\x20-\x7e]|^ | $|^=\?base64\?.*\?=$/.test(value) ? "=?base64?" + Buffer.from(value).toString("base64") + "?=" : value;
}
// Older servers answer a request without a session with 400 (as the 2025 spec asks), and some with 404 or 405.
function needsHandshake(e: unknown) {
    if (e instanceof StreamableHTTPError && [400, 404, 405].includes(e.code ?? 0))
        return true;
    const supported = e instanceof McpError && e.code === -32022 && isObject(e.data) ? e.data.supported : undefined;
    return Array.isArray(supported) && supported.some(v => SUPPORTED_PROTOCOL_VERSIONS.includes(v));
}
export function makeBackend(name: string, cfg: Config, token: () => Promise<string | null>, onAuth: (challenge: string | null, access?: string, call?: boolean) => void, onClose: () => void, own: (f: () => void) => () => void, stderrLine: (s: string) => void) {
    const s = cfg.servers[name]!, timeout = (s.timeouts.connect_s ?? cfg.hub.lifecycle.connect_timeout_s) * 1000;
    const client = new Client(clientInfo);
    let stateless = !s.command && s.transport === "streamable-http";
    let closing = false, listProbe = false, expiredSession = false;
    let closeJob: Promise<void> | undefined;
    const lifetime = new AbortController();
    const fetcher = async (url: string | URL, init: RequestInit = {}, mirrors?: Headers) => {
        if (new URL(url).origin !== new URL(s.url!).origin)
            throw new HubError("transport", "Backend requested a different origin");
        const headers = new Headers(init.headers);
        for (const [k, v] of Object.entries(s.headers))
            headers.set(k, v);
        if (mirrors) {
            headers.delete("Mcp-Name");
            mirrors.forEach((value, key) => headers.set(key, value));
        }
        let access: string | null = null;
        if (s.oauth && s.auth_owner !== "upstream") {
            access = await token();
            if (!access)
                throw Object.assign(new HubError("auth_required", "Sign in to " + name), { refused: true });
            headers.set("Authorization", "Bearer " + access);
        }
        const signal = init.signal ? AbortSignal.any([lifetime.signal, init.signal]) : lifetime.signal;
        const res = await fetch(url, { ...init, signal, headers, redirect: "error" });
        if (mirrors && [400, 404, 405].includes(res.status)) {
            // A modern error is not a request for the legacy handshake. A modern server reports an unknown method as 404 with -32601.
            let body: unknown;
            try { body = await res.json(); }
            catch (e) { if (!(e instanceof SyntaxError)) throw e; }
            const error = isObject(body) && isObject(body.error) ? body.error : undefined;
            if (error && typeof error.code === "number" && (mirrors.has("Mcp-Name") || [-32020, -32021, -32022].includes(error.code) || res.status === 404 && error.code === -32601))
                throw new McpError(error.code, String(error.message), error.data);
            throw new StreamableHTTPError(res.status, "Backend rejected the stateless request");
        }
        if (res.status === 404 && headers.has("mcp-session-id")) {
            expiredSession = true;
            await res.body?.cancel();
            throw new HubError("transport", "Backend session expired", { retryable: "yes" });
        }
        const challenge = res.headers.get("www-authenticate");
        if (res.status === 401 || res.status === 403 && /\bBearer\s.*\berror\s*=\s*(?:"invalid_token"|invalid_token\b)/i.test(challenge ?? "")) {
            if (!closing)
                onAuth(challenge, access ?? undefined, typeof init.body === "string" && /"method"\s*:\s*"tools\/call"/.test(init.body));
            await res.body?.cancel();
            throw Object.assign(new HubError("auth_required", name + " needs sign-in"), { refused: true });
        }
        if (res.status === 403) {
            const reader = res.body?.getReader();
            let detail = "";
            try {
                // The backend contract caps HTTP error evidence at 4096 bytes.
                if (reader) {
                    const chunk = await reader.read();
                    if (chunk.value) detail = Buffer.from(chunk.value.subarray(0, 4096)).toString();
                }
            } finally { await reader?.cancel(); }
            throw Object.assign(new HubError("upstream_error", "HTTP 403: " + (detail || "Permission denied")), { refused: true });
        }
        if ([502, 503, 504].includes(res.status)) {
            await res.body?.cancel();
            throw new HubError("upstream_unavailable", name + " returned HTTP " + res.status);
        }
        return res;
    };
    const transport = s.command ? new ChildTransport(cfg, s, own, stderrLine) : s.transport === "sse" ?
        new SSEClientTransport(new URL(s.url!), { fetch: fetcher, eventSourceInit: { fetch: fetcher } }) : new StreamableHTTPClientTransport(new URL(s.url!), { fetch: fetcher });
    client.onclose = () => {
        if (!closing)
            onClose();
    };
    const opts = (ms: number, signal?: AbortSignal) => ({ timeout: ms, signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(ms), ...(signal ? [signal] : [])]) });
    // SDK 1.x Client.connect always initializes a session. Modern HTTP instead
    // uses one SDK transport per request, closed on completion or cancellation.
    async function request(params: { cursor?: string } | { name: string; arguments: Record<string, unknown> }, signal: AbortSignal) {
        signal.throwIfAborted();
        const method = "name" in params ? "tools/call" : "tools/list", id = requestId();
        const mirrors = new Headers({ "MCP-Protocol-Version": protocol, "Mcp-Method": method });
        if ("name" in params)
            mirrors.set("Mcp-Name", encodeToolName(params.name));
        const stream = new StreamableHTTPClientTransport(new URL(s.url!), { fetch: (url, init) => fetcher(url, init, mirrors) });
        const { promise, resolve, reject } = Promise.withResolvers<Result>();
        const cancel = () => reject(signal.reason);
        stream.onerror = reject;
        stream.onmessage = message => {
            if (isJSONRPCErrorResponse(message) && (message.id == null || message.id === id))
                reject(new McpError(message.error.code, message.error.message, message.error.data));
            else if (isJSONRPCResultResponse(message) && message.id === id)
                resolve(message.result);
        };
        await stream.start();
        try {
            signal.throwIfAborted();
            signal.addEventListener("abort", cancel, { once: true });
            void stream.send({ jsonrpc: "2.0", id, method, params: { ...params, _meta: statelessMeta } }).catch(reject);
            return await promise;
        } finally {
            signal.removeEventListener("abort", cancel);
            await stream.close();
        }
    }
    const list = async (options: ReturnType<typeof opts>, cursor?: string) => stateless
        ? ListToolsResultSchema.parse(await request({ cursor }, options.signal))
        : client.listTools({ cursor, _meta: clientCapabilities }, options);
    async function discover(options: ReturnType<typeof opts>) {
        if (stateless) {
            try {
                return await list(options);
            }
            catch (e) {
                if (!needsHandshake(e))
                    throw e;
                options.signal.throwIfAborted();
                stateless = false;
            }
        }
        await client.connect(transport, options);
        return list(options);
    }
    async function probe(signal?: AbortSignal) {
        if (expiredSession)
            throw new HubError("transport", "Backend session expired");
        const options = opts((s.timeouts.probe_s ?? cfg.hub.lifecycle.probe_timeout_s) * 1000, signal);
        if (!stateless && !listProbe) {
            try {
                await client.ping(options);
                return;
            }
            catch (e) {
                if ((e as {
                    code?: number;
                }).code !== -32601)
                    throw e;
                listProbe = true;
            }
        }
        if (stateless)
            await list(options);
        else
            await client.listTools({}, options);
    }
    return {
        async connect() {
            const options = opts(timeout);
            let timer: NodeJS.Timeout | undefined;
            const ready = async () => {
                const first = await discover(options);
                const tools = [];
                const seen = new Set<string>();
                let cursor: string | undefined;
                for (let page = 0; page < 50; page++) {
                    const batch = page === 0 ? first : await list(options, cursor);
                    tools.push(...batch.tools);
                    cursor = batch.nextCursor;
                    if (!cursor || seen.has(cursor))
                        break;
                    seen.add(cursor);
                }
                if (!stateless)
                    await probe(options.signal);
                return tools;
            };
            // The SDK's request deadline does not cover opening a legacy SSE stream.
            try {
                return await Promise.race([ready(), new Promise<never>((_, reject) => {
                        timer = setTimeout(() => { lifetime.abort(); reject(new HubError("transport", "Backend connection timed out")); }, timeout).unref();
                    })]);
            }
            catch (e) {
                if (transport instanceof ChildTransport && transport.jobFailure)
                    throw new HubError("transport", transport.jobFailure + ". See logs " + name);
                throw e;
            }
            finally {
                clearTimeout(timer);
            }
        }, probe,
        // `answer` carries a person's response to an input-required result: the same call, retried with the server's state.
        async call(tool: string, args: Record<string, unknown>, answer?: { requestState?: string; inputResponses: Record<string, unknown> }) {
            const params = { name: tool, arguments: args, ...answer };
            const options = opts((s.timeouts.call_s ?? cfg.hub.lifecycle.call_timeout_s) * 1000);
            const result = stateless ? CallToolResultSchema.parse(await request(params, options.signal))
                : await client.request({ method: "tools/call", params: { ...params, _meta: clientCapabilities } }, CallToolResultSchema, options);
            // A legacy envelope contains private continuation state, not a successful tool payload.
            const wrapped = result.structuredContent?.inputRequiredResult;
            // The backend asked for approval instead of running the tool, so a write did not happen.
            if (isObject(wrapped) && wrapped.resultType === "RESULT_TYPE_INPUT_REQUIRED")
                throw Object.assign(new HubError("upstream_error", "Backend returned an unsupported approval envelope; the requested data was not returned"), { refused: true });
            return result;
        },
        close(budget = cfg.hub.lifecycle.close_timeout_s * 1000) {
            return closeJob ??= (async () => {
                closing = true;
                if (transport instanceof ChildTransport)
                    transport.closeBudget = budget;
                if (transport instanceof StreamableHTTPClientTransport && transport.sessionId && !expiredSession) {
                    let timer: NodeJS.Timeout | undefined;
                    try {
                        await Promise.race([transport.terminateSession().catch(() => { }), new Promise<void>(r => { timer = setTimeout(r, Math.min(1000, budget / 2)).unref(); })]);
                    }
                    finally {
                        clearTimeout(timer);
                    }
                }
                lifetime.abort();
                await client.close();
            })();
        }
    };
}
