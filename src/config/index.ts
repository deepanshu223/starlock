import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import { isObject, hash } from "../contracts/index.ts";
const textMap = z.record(z.string(), z.string());
const names = z.array(z.string());
const pattern = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?$/).refine(v => v !== "callback", "callback is reserved");
export const loopback = (host: string) => ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host);
export function trustedUrl(v: string) {
    try {
        const u = new URL(v);
        return !u.username && !u.password && (u.protocol === "https:" || u.protocol === "http:" && loopback(u.hostname));
    }
    catch {
        return false;
    }
}
const n = (a: number, b: number, d: number) => z.int().min(a).max(b).default(d);
const hintFields = { wrapper_keys: names.optional(), display_keys: names.optional(), noise_fields: names.optional(),
    priority_fields: names.optional(), exclude_fields: names.optional(), merge_objects: names.optional(), cursor_fields: names.optional() };
const hints = z.strictObject({ ...hintFields, tools: z.record(z.string(), z.strictObject(hintFields)).optional() });
const oauthFields = z.strictObject({ authorization_server: z.string().refine(trustedUrl).optional(), client_id: z.string().optional(), client_secret: z.string().optional(),
    scopes: z.array(z.string().regex(/^\S+$/)).min(1).optional(), redirect_uri: z.string().optional() });
const server = z.strictObject({
    command: z.string().min(1).optional(), args: names.default([]), env: textMap.default({}), inherit_env: z.boolean().default(false), cwd: z.string().optional(),
    url: z.string().refine(trustedUrl, "use HTTPS or loopback HTTP").optional(), transport: z.enum(["streamable-http", "sse"]).optional(),
    headers: textMap.default({}), oauth: oauthFields.optional(),
    auth_owner: z.enum(["hub", "upstream"]).optional(), auth_hint: z.string().optional(), disabled: z.boolean().default(false),
    description: z.string().optional(), prefix: z.union([z.boolean(), z.string().regex(/^[A-Za-z0-9_-]{1,32}$/)]).default(true),
    labels: z.strictObject({ read: names.default([]), write: names.default([]) }).prefault({}), shaping: hints.prefault({}),
    timeouts: z.strictObject({ connect_s: z.int().positive().optional(), call_s: z.int().positive().optional(), probe_s: z.int().positive().optional() }).prefault({})
}).superRefine((v, c) => {
    const issue = (path: string, message: string) => c.addIssue({ code: "custom", path: [path], message });
    if (Boolean(v.command) === Boolean(v.url))
        issue("command", "set exactly one of command or url");
    if (v.url && !v.transport)
        issue("transport", "choose streamable-http or sse");
    if (v.oauth && !v.url)
        issue("oauth", "OAuth requires a remote server");
    if (v.oauth && Object.keys(v.headers).some(k => k.toLowerCase() === "authorization"))
        issue("headers", "choose OAuth or an Authorization header");
    if (v.auth_owner === "hub" && !v.oauth)
        issue("auth_owner", "hub-owned login requires oauth");
});
const schema = z.strictObject({
    servers: z.record(pattern, server),
    hub: z.strictObject({
        server: z.strictObject({ host: z.enum(["localhost", "127.0.0.1", "::1"]).default("127.0.0.1"), port: n(1024, 65535, 57384) }).prefault({}),
        data_dir: z.string().default("~/.starlock"),
        lifecycle: z.strictObject({ connect_timeout_s: n(1, 600, 30), call_timeout_s: n(1, 3600, 120), probe_interval_s: n(5, 3600, 60), probe_timeout_s: n(1, 120, 10),
            backoff_initial_s: n(1, 60, 1), backoff_max_s: n(1, 3600, 900), max_restarts_per_hour: n(1, 1000, 20), call_wait_ready_s: n(0, 120, 10), shutdown_deadline_s: n(1, 120, 10), close_timeout_s: n(1, 60, 5) }).prefault({}),
        shaping: z.strictObject({ threshold_kb: n(1, 1024, 10), single_record_max_kb: n(1, 1024, 32), summary_max_kb: n(1, 64, 6), raw_max_kb: n(1, 4096, 128),
            page_kb: n(4, 1024, 32), fetch_max_kb: n(4, 16384, 1024), max_columns: n(3, 50, 12), hints: hints.prefault({}) }).prefault({}),
        archive: z.strictObject({ ttl_days: n(1, 365, 7), reuse_max_age_min: n(0, 10080, 60), sweep_interval_min: n(5, 1440, 60), optimize_interval_h: n(1, 168, 24),
            max_size_mb: n(16, 102400, 1024), index_max_kb: n(4, 1024, 64) }).prefault({}),
        output: z.strictObject({ dir: z.string().optional(), allowed_roots: names.optional() }).prefault({}),
        oauth: z.strictObject({ client_name: z.string().default("starlock"), refresh_fraction: z.number().min(.5).max(.95).default(.8),
            key_env: z.string().default("STARLOCK_ENCRYPTION_KEY"), login_timeout_s: n(60, 3600, 600) }).prefault({}),
        logging: z.strictObject({ level: z.enum(["debug", "info", "warn", "error"]).default("info"), max_file_mb: n(1, 1024, 10), max_files: n(1, 100, 5),
            mask_emails: z.boolean().default(true), child_lines_per_min: n(10, 100000, 120), summary_interval_min: n(5, 1440, 60) }).prefault({}),
        discovery: z.strictObject({ find_limit: n(1, 50, 10) }).prefault({}), approvals: z.strictObject({ timeout_s: n(1, 86400, 600) }).prefault({}), search: z.strictObject({ default_limit: n(1, 100, 20) }).prefault({})
    }).prefault({})
});
export type ServerConfig = z.infer<typeof server> & {
    disabled_reason?: string;
    inheritedEnvironment?: NodeJS.ProcessEnv;
};
export class ConfigError extends Error {
    exitCode: number;
    constructor(message: string, code = 1) { super(message); this.exitCode = code; }
}
export function expandPath(s: string, base: string) { return resolve(base, /^~(?:[\\/]|$)/.test(s) ? join(homedir(), s.slice(1)) : s); }
export function loadConfig(path = process.env.STARLOCK_CONFIG ?? join(homedir(), ".config", "starlock", "config.json")) {
    const abs = expandPath(path, process.cwd());
    if (!existsSync(abs))
        throw new ConfigError("Config file not found: " + abs, 2);
    const file = realpathSync(abs), base = dirname(file), raw = readFileSync(file, "utf8");
    let input: unknown;
    try {
        input = JSON.parse(raw.replace(/^\uFEFF/, ""));
    }
    catch {
        throw new ConfigError("Invalid JSON in " + file, 2);
    }
    const warnings: string[] = [];
    const invalidOAuth = new Map<string, string>();
    if (isObject(input) && isObject(input.servers))
        for (const [name, s] of Object.entries(input.servers)) {
            if (!isObject(s) || s.oauth === undefined)
                continue;
            const check = oauthFields.safeParse(s.oauth);
            if (!check.success && !check.error.issues.some(i => i.code === "unrecognized_keys")) {
                invalidOAuth.set(name, "oauth." + check.error.issues[0]!.path.join(".") + " is invalid");
                s.oauth = {};
            }
        }
    const parsed = schema.safeParse(input);
    if (!parsed.success)
        throw new ConfigError(parsed.error.issues.map(i => i.path.join(".") + ": " + i.message).join("\n"));
    const { hub, servers } = parsed.data;
    if (hub.lifecycle.backoff_initial_s > hub.lifecycle.backoff_max_s || hub.shaping.threshold_kb > Math.min(hub.shaping.single_record_max_kb, hub.shaping.raw_max_kb) ||
        hub.shaping.page_kb > hub.shaping.fetch_max_kb)
        throw new ConfigError("Check the lifecycle backoff and shaping size ranges in " + file);
    const dotenv = join(base, ".env"), fromFile = existsSync(dotenv) ? parseEnv(readFileSync(dotenv, "utf8")) : {};
    const env = { ...process.env, ...fromFile }, used = new Set<string>(), prefixes = new Set<string>();
    const resolved: Record<string, ServerConfig> = Object.create(null);
    for (const [name, s] of Object.entries(servers)) {
        const cfg: ServerConfig = { ...s, cwd: expandPath(s.cwd ?? ".", base) };
        if (s.inherit_env)
            cfg.inheritedEnvironment = env;
        const replace = (v: string) => {
            const m = /^\$([A-Za-z_][A-Za-z_0-9]*)$/.exec(v);
            if (!m)
                return v;
            const key = m[1]!;
            used.add(key);
            if (env[key] === undefined) {
                cfg.disabled = true;
                cfg.disabled_reason = "missing_env: " + key;
            }
            return env[key] ?? "";
        };
        for (const map of [cfg.env, cfg.headers])
            for (const [k, v] of Object.entries(map))
                map[k] = replace(v);
        if (cfg.oauth?.client_id)
            cfg.oauth.client_id = replace(cfg.oauth.client_id);
        if (cfg.oauth?.client_secret)
            cfg.oauth.client_secret = replace(cfg.oauth.client_secret);
        if (cfg.oauth?.redirect_uri) {
            try {
                const u = new URL(cfg.oauth.redirect_uri);
                if (u.protocol !== "http:" || !loopback(u.hostname) || Number(u.port) !== hub.server.port || u.pathname !== "/auth/callback" || u.search || u.hash || u.username || u.password)
                    throw 0;
            }
            catch {
                invalidOAuth.set(name, "oauth.redirect_uri must point to this hub's loopback /auth/callback");
            }
        }
        if (cfg.oauth?.client_secret && !cfg.oauth.client_id)
            invalidOAuth.set(name, "oauth.client_secret requires client_id");
        if (invalidOAuth.has(name)) {
            cfg.disabled = true;
            cfg.disabled_reason = "invalid_config: " + invalidOAuth.get(name);
            warnings.push(name + ": " + cfg.disabled_reason);
        }
        const prefix = cfg.prefix === true ? name + "__" : cfg.prefix;
        if (prefix && prefixes.has(prefix))
            throw new ConfigError("Duplicate tool prefix: " + prefix);
        if (prefix)
            prefixes.add(prefix);
        resolved[name] = cfg;
    }
    used.add(hub.oauth.key_env);
    const unused = Object.keys(fromFile).filter(k => !used.has(k));
    if (unused.length)
        warnings.push("Unused .env variables: " + unused.join(", "));
    hub.data_dir = expandPath(hub.data_dir, base);
    const dir = expandPath(hub.output.dir ?? join(hub.data_dir, "output"), base);
    const roots = (hub.output.allowed_roots ?? [dir]).map(s => expandPath(s, base));
    return { file, hash: hash(raw).slice(0, 12), hub: { ...hub, output: { dir, allowed_roots: roots } }, servers: resolved, env, warnings, dotenvSecrets: Object.values(fromFile) };
}
export type Config = ReturnType<typeof loadConfig>;
export function childEnvironment(s: ServerConfig, cfg: Config) {
    const child: Record<string, string> = Object.create(null);
    const base = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|TZ|TMPDIR|LC_.*)$/i;
    const win = /^(SystemRoot|ComSpec|PATHEXT|USERPROFILE|TEMP|TMP|SystemDrive)$/i;
    for (const [k, v] of Object.entries(s.inheritedEnvironment ?? process.env))
        if (v !== undefined && (s.inherit_env || base.test(k) || process.platform === "win32" && win.test(k)))
            child[k] = v;
    Object.assign(child, s.env);
    for (const k of Object.keys(child))
        if (k.toLowerCase() === cfg.hub.oauth.key_env.toLowerCase())
            delete child[k];
    return child;
}
