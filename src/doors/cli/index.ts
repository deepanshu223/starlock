import { createReadStream, existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs, type ParseArgsOptionDescriptor } from "node:util";
import { type Config, ConfigError, loadConfig, loopback } from "../../config/index.ts";
import { isObject, parseExact, unsafeInteger, type Dict, type opsNames } from "../../contracts/index.ts";
import { version } from "../../runtime/index.ts";

type Op = typeof opsNames[number];
type Flag = keyof typeof flags;
type Command = {
    op?: Op;
    synopsis: string;
    summary: string;
    positional?: [key: string, required?: true];
    flags?: Flag[];
};

const flags = {
    config: "FILE   Use this hub config (otherwise STARLOCK_CONFIG or the normal config path).",
    url: "URL   Use the running hub's loopback HTTP endpoint without loading a config.",
    help: "Show usage.",
    args: "JSON   Backend arguments as one JSON object.",
    "args-file": "FILE   Read backend arguments as JSON; use - for standard input.",
    arg: "KEY=VALUE   Set a string argument; repeat for multiple arguments.",
    fresh: "Bypass archive reuse for this call.",
    format: "MODE   auto, raw (payload), original (complete SDK result), or summary.",
    scope: "NAME   Archive scope.",
    "output-file": "PATH   Write the full payload, or the complete SDK result with --format original.",
    server: "NAME   Restrict discovery to one backend.",
    limit: "N   Maximum results or items requested.",
    offset: "N   Continue from next.offset returned by the hub.",
    "available-only": "List only available tools.",
    "include-unavailable": "Include tools from disabled backends too.",
    tool: "NAME   Filter by tool (search also accepts a glob), or fetch its latest entry.",
    mode: "MODE   bm25 or substring.",
    "since-hours": "HOURS   Search entries no older than this age.",
    view: "VIEW   auto, summary, raw (payload), original (SDK result; new entries only), or snippet.",
    query: "TEXT   Text to locate in a snippet.",
    "max-bytes": "N   Requested size of a raw fetch page.",
    approval: "ID   Fetch the result of a call you approved.",
    verbose: "Include per-server details."
} as const;

const commands: Record<string, Command> = {
    tools: { op: "list_tools", synopsis: "tools [PREFIX]", summary: "List servers and tool counts, or browse tools matching a prefix.", positional: ["prefix"], flags: ["offset", "available-only", "include-unavailable"] },
    find: { op: "hub_find_tools", synopsis: "find QUERY", summary: "Find backend tools by keyword, or by a server's name or prefix.", positional: ["query", true], flags: ["server", "limit"] },
    describe: { op: "hub_describe_tool", synopsis: "describe TOOL", summary: "Show a backend tool's input schema and required arguments.", positional: ["name", true] },
    call: { op: "call_tool", synopsis: "call TOOL", summary: "Run one backend tool through the hub.", positional: ["name", true], flags: ["arg", "args", "args-file", "scope", "fresh", "format", "output-file"] },
    search: { op: "hub_search", synopsis: "search [QUERY]", summary: "Search or list archived responses.", positional: ["query"], flags: ["scope", "tool", "mode", "since-hours", "limit"] },
    fetch: { op: "hub_fetch", synopsis: "fetch [ENTRY_ID]", summary: "Fetch a stored response by ID, or use --tool for the latest one.", positional: ["entry_id"], flags: ["tool", "approval", "view", "query", "offset", "limit", "max-bytes"] },
    approvals: { op: "hub_status", synopsis: "approvals", summary: "List calls waiting for your approval, with the link to answer each." },
    status: { op: "hub_status", synopsis: "status [SERVER]", summary: "Show the running hub and its backend connections.", positional: ["server"], flags: ["verbose"] },
    reconnect: { op: "hub_reconnect", synopsis: "reconnect SERVER", summary: "Reconnect and probe one backend.", positional: ["server", true] },
    reload: { op: "hub_reconnect", synopsis: "reload SERVER", summary: "Reread one backend's config and .env, then reconnect it.", positional: ["server", true] },
    auth: { op: "hub_status", synopsis: "auth SERVER", summary: "Show sign-in instructions for one backend.", positional: ["server", true] },
    doctor: { op: "hub_status", synopsis: "doctor", summary: "Check the live hub and report backends that need attention." },
    logs: { synopsis: "logs [SERVER]", positional:["server"], summary: "Print the active hub log or one backend's redacted stderr log." }
};

const switches: readonly Flag[] = ["help", "fresh", "verbose", "available-only", "include-unavailable"];
const numeric: readonly Flag[] = ["limit", "offset", "max-bytes", "since-hours"];

function allowed(c: Command): Flag[] {
    return ["help", "config", ...(c.op ? ["url" as const] : []), ...(c.flags ?? [])];
}

export function cliUsage(command?: string): string {
    const c = command && Object.hasOwn(commands, command) ? commands[command] : undefined;
    if (c) return [
        "Usage: starlock " + c.synopsis + " [options]", c.summary, "",
        ...allowed(c).map(k => "  --" + k + "  " + flags[k])
    ].join("\n");
    return [
        "Usage: starlock COMMAND [options]", "",
        "  serve [CONFIG]       Start the hub in the foreground.",
        "  check-config [CONFIG]   Validate the configuration without starting the hub.",
        ...Object.values(commands).map(v => "  " + v.synopsis.padEnd(21) + v.summary),
        "  --version              Print the installed version.",
        "", "Use COMMAND --help for its options. Live commands accept --config FILE or --url http://127.0.0.1:PORT/mcp.",
        "Operations print the hub's JSON result. Exit codes: 0 success, 1 operation or connection failure, 2 usage error."
    ].join("\n");
}

class UsageError extends Error {}

function endpoint(s: string): URL {
    let u: URL;
    try { u = new URL(s); } catch { throw new UsageError("Invalid --url; use http://127.0.0.1:PORT/mcp"); }
    if (u.protocol !== "http:" || !loopback(u.hostname) || u.username || u.password || u.search || u.hash || !["/", "/mcp"].includes(u.pathname))
        throw new UsageError("--url must be a loopback HTTP address with path /mcp and no credentials or query");
    u.pathname = "/mcp";
    return u;
}

function address(config?: string): URL {
    const { host, port } = loadConfig(config).hub.server;
    return endpoint("http://" + (host === "::1" ? "[::1]" : host) + ":" + port);
}

// One POST to the existing stateless door. A dropped reply must not replay a write.
async function invoke(url: URL, op: Op, args: Dict): Promise<Dict> {
    const wire = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: op, arguments: args } });
    const res = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
        const req = request(url, { method: "POST", agent: false, headers: {
            "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Content-Length": Buffer.byteLength(wire)
        } }, resolve);
        req.once("error", reject);
        req.end(wire);
    });
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    if (res.statusCode !== 200) throw new Error("HTTP " + res.statusCode + " from the hub");
    const msg: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!isObject(msg) || msg.jsonrpc !== "2.0" || msg.id !== 1) throw new Error("Unexpected JSON-RPC reply");
    if (isObject(msg.error)) throw new Error(String(msg.error.message ?? "MCP request failed"));
    const env = isObject(msg.result) && msg.result.structuredContent;
    if (!isObject(env) || typeof env.ok !== "boolean" || env.op !== op || typeof env.request_id !== "string")
        throw new Error("Response is not a Starlock Hub operation result");
    return env;
}

function numberValue(s: string, name: string, integer = true) {
    const n = Number(s);
    if (!s.trim() || !Number.isFinite(n) || (integer && !Number.isSafeInteger(n)))
        throw new UsageError(name + " needs " + (integer ? "an integer" : "a number"));
    return n;
}

function argumentsObject(v: Dict): Dict {
    if ([v.arg, v.args, v["args-file"]].filter(x => x !== undefined).length > 1)
        throw new UsageError("Choose one of --arg, --args, or --args-file");
    if (Array.isArray(v.arg)) {
        const args: Dict = Object.create(null);
        for (const pair of v.arg) {
            if (typeof pair !== "string") throw new UsageError("--arg needs KEY=VALUE");
            const i = pair.indexOf("="), key = pair.slice(0, i);
            if (i <= 0 || Object.hasOwn(args, key)) throw new UsageError("Each --arg needs a unique KEY=VALUE");
            args[key] = pair.slice(i + 1);
        }
        return args;
    }
    let input = v.args;
    if (typeof v["args-file"] === "string") {
        const file = v["args-file"];
        if (file === "-" && process.stdin.isTTY) throw new UsageError("Pipe a JSON object to --args-file -");
        try { input = readFileSync(file === "-" ? 0 : file, "utf8"); }
        catch { throw new UsageError("Cannot read backend arguments from " + file); }
    }
    if (input === undefined) return {};
    let obj: unknown;
    try { obj = parseExact(String(input).replace(/^\uFEFF/, "")); } catch {}
    const big = unsafeInteger(obj);
    if (big) throw new UsageError(big.path + " is the integer " + big.digits + ", too large for a JSON number to carry exactly; pass it as a string");
    if (isObject(obj)) return obj;
    throw new UsageError("Backend arguments must be a JSON object; --args-file avoids shell quoting");
}

function report(command: string, result: Dict, url: URL): Dict {
    if (result.ok && command === "approvals") {
        const pending = isObject(result.data) && isObject(result.data.approvals) ? result.data.approvals.pending : undefined;
        if (!Array.isArray(pending)) throw new Error("Hub status did not list approvals");
        return { ok: true, pending };
    }
    if (!result.ok || !["doctor", "auth"].includes(command)) return result;
    const servers = isObject(result.data) ? result.data.servers : undefined;
    if (!Array.isArray(servers) || !servers.every(isObject)) throw new Error("Hub status did not contain a backend list");
    if (command === "doctor") {
        const issues = servers.filter(s => s.state === "disabled" ? Boolean(s.reason) : s.state !== "ready" || s.failing === true || ["missing","expired","invalid","refresh_failing"].includes(String(s.auth_state)));
        return { ok: issues.length === 0, endpoint: url.href, servers: servers.length, ready: servers.filter(s => s.state === "ready").length, issues };
    }
    const s = servers[0];
    if (!s || !isObject(s.auth)) throw new Error("The hub did not report authentication details");
    const login = s.auth.owner === "hub" && s.state !== "disabled"
        ? new URL("/auth/" + encodeURIComponent(String(s.server)), url).href : undefined;
    return { ok: true, server: s.server, owner: s.auth.owner, state: s.auth.state, sign_in_url: login,
        hint: s.state === "disabled" ? s.reason ?? "The backend is disabled." : login ? "Open the sign-in URL in your browser." :
            s.hint ?? (s.auth.owner === "upstream" ? "Use the backend's own sign-in process." : "No hub-managed sign-in is configured.") };
}

async function runClient(command: string, argv: string[]): Promise<number> {
    if (!Object.hasOwn(commands, command)) {
        console.error("Unknown command: " + command + ". Run starlock --help."); return 2;
    }
    const c = commands[command]!;
    try {
        const options: Record<string, ParseArgsOptionDescriptor> = Object.create(null);
        for (const k of allowed(c)) options[k] = { type: switches.includes(k) ? "boolean" : "string", multiple: k === "arg" };
        let parsed;
        try { parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true }); }
        catch (e) { throw new UsageError((e as Error).message); }
        const { values: v, positionals } = parsed;
        if (v.help) { console.log(cliUsage(command)); return 0; }
        const [field, required] = c.positional ?? [];
        if (positionals.length > (field ? 1 : 0) || (required && !positionals[0]))
            throw new UsageError("Expected " + c.synopsis + " (quote multiword queries)");
        if (v.url !== undefined && v.config !== undefined) throw new UsageError("Choose either --url or --config");
        const path = v.config as string | undefined;
        if (command === "logs") {
            const cfg=loadConfig(path), name=positionals[0];
            if(name && !Object.hasOwn(cfg.servers,name))throw new UsageError("Unknown backend: "+name);
            const file = name ? join(cfg.hub.data_dir,"logs","servers",name+".log") : join(cfg.hub.data_dir, "logs", "hub.log");
            // A program that never wrote to standard error has no log; that is not a failure. A missing hub log suggests another config.
            if (!existsSync(file)) {
                console.error(name ? name + " has not written anything to its standard error yet, so there is no log to show."
                    : "There is no hub log in " + join(cfg.hub.data_dir, "logs") + " yet. Check that this is the config the hub runs with.");
                return name ? 0 : 1;
            }
            await pipeline(createReadStream(file), process.stdout, { end: false });
            return 0;
        }
        const p: Dict = {};
        if (field && positionals[0] !== undefined) p[field] = field === "entry_id" ? numberValue(positionals[0], "ENTRY_ID") : positionals[0];
        if (command === "call") p.arguments = argumentsObject(v);
        if (command === "auth" || command === "doctor") p.verbose = true;
        if (command === "reload") p.reload = true;
        if (command === "fetch" && p.entry_id === undefined && v.tool === undefined && v.approval === undefined) throw new UsageError("Provide an entry ID, --tool NAME or --approval ID");
        if (v["available-only"] && v["include-unavailable"]) throw new UsageError("Choose one availability filter");
        if (command === "tools" && !p.prefix && (v.offset !== undefined || v["available-only"] || v["include-unavailable"]))
            throw new UsageError("Give a tool prefix to page or filter the list; tools alone lists servers");
        if (v["available-only"] || v["include-unavailable"]) p.include_unavailable = Boolean(v["include-unavailable"]);
        for (const k of c.flags ?? []) {
            if (v[k] === undefined || ["arg","args","args-file","available-only","include-unavailable"].includes(k)) continue;
            p[k === "approval" ? "approval_id" : k.replaceAll("-", "_")] = numeric.includes(k) ? numberValue(String(v[k]), "--" + k, k !== "since-hours") : v[k];
        }
        const url = typeof v.url === "string" ? endpoint(v.url) : address(path);
        let result: Dict;
        try { result = report(command, await invoke(url, c.op!, p), url); }
        catch (e) {
            console.error("No usable reply from " + url.href + ": " + (e as Error).message + ". Check the hub is running at this address.");
            if (command === "call") console.error("If this tool writes data, check whether the action happened before trying again.");
            return 1;
        }
        console.log(JSON.stringify(result, null, process.stdout.isTTY ? 2 : undefined));
        return result.ok ? 0 : 1;
    } catch (e) {
        console.error((e as Error).message);
        if (e instanceof UsageError) { console.error("See starlock " + command + " --help."); return 2; }
        return e instanceof ConfigError ? e.exitCode : 1;
    }
}

export async function runCli(argv: string[], start: (cfg: Config) => Promise<void>): Promise<number> {
    const [command, ...args] = argv;
    if (!command) { console.error(cliUsage()); return 2; }
    if (command === "--version" && !args.length) { console.log("starlock " + version); return 0; }
    if (command === "--help" && !args.length) { console.log(cliUsage()); return 0; }
    if (command !== "serve" && command !== "check-config") return runClient(command, args);
    const usage = "Usage: starlock " + command + " [CONFIG]";
    if (args.length === 1 && args[0] === "--help") { console.log(usage); return 0; }
    if (args.length > 1 || args[0]?.startsWith("-")) { console.error(usage); return 2; }
    try {
        const cfg = loadConfig(args[0]);
        for (const warning of cfg.warnings) console.error("warning: " + warning);
        if (command === "serve") await start(cfg);
        else console.log(JSON.stringify({ config: cfg.file, data_dir: cfg.hub.data_dir, port: cfg.hub.server.port,
            servers: Object.entries(cfg.servers).map(([name, s]) => ({ name, kind: s.command ? "stdio" : s.transport,
                disabled: s.disabled, reason: s.disabled_reason })) }, null, 2));
        return 0;
    } catch (e) {
        if (e instanceof ConfigError) { console.error(e.message); return e.exitCode; }
        if ((e as NodeJS.ErrnoException).code === "EADDRINUSE") {
            console.error("The hub's port is already in use; stop the other process or set a different hub.server.port"); return 3;
        }
        console.error((command === "serve" ? "Cannot start hub: " : "Cannot check config: ") + (e as Error).message);
        return 1;
    }
}
