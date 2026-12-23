import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, lstatSync, writeFileSync, chmodSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { basename, join } from "node:path";
import type { Config } from "../config/index.ts";
export function logger(cfg: Config) {
    const folder = join(cfg.hub.data_dir, "logs"), serverDir = join(folder, "servers");
    mkdirSync(serverDir, { recursive: true, mode: 0o700 });
    let closed = false;
    const secrets = new Set<string>(), limits = new Map<string, {
        count: number;
        dropped: number;
        timer: NodeJS.Timeout;
    }>();
    function register(value: unknown) { if (typeof value === "string" && value.length >= 6) {
        secrets.add(value);
        for (const part of value.split(/\r?\n/))
            if (part.length >= 6)
                secrets.add(part);
    } }
    function registerConfig(c: Config) {
        for (const v of c.dotenvSecrets)
            register(v);
        for (const s of Object.values(c.servers)) {
            for (const v of [...Object.values(s.env), ...Object.values(s.headers)])
                register(v);
            register(s.oauth?.client_secret);
        }
        register(c.env[c.hub.oauth.key_env]);
    }
    registerConfig(cfg);
    function clean(v: string) {
        let s = stripVTControlCharacters(v).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
        for (const secret of secrets)
            s = s.replaceAll(secret, "[redacted]");
        s = s.replace(/\bBearer\s+[^\s,;"']+/gi, "Bearer [redacted]")
            .replace(/(\b(?:code|state|access_token|refresh_token|id_token|client_secret|code_verifier|token)=)[^&#\s]*/gi, "$1[redacted]");
        return cfg.hub.logging.mask_emails ? s.replace(/\b([\w.+-])[\w.+-]*@([\w.-]+\.\w+)/g, "$1***@$2") : s;
    }
    function append(file: string, line: string) {
        try {
            const max = cfg.hub.logging.max_file_mb * 1024 * 1024;
            if (existsSync(file) && statSync(file).size + Buffer.byteLength(line) > max) {
                for (let i = cfg.hub.logging.max_files; i > 0; i--) {
                    const prev = i === 1 ? file : file + "." + (i - 1);
                    if (existsSync(prev))
                        renameSync(prev, file + "." + i);
                }
            }
            appendFileSync(file, line, { mode: 0o600 });
        }
        catch {
            process.stderr.write("starlock: cannot write " + basename(file) + "\n");
        }
    }
    function write(level: "debug" | "info" | "warn" | "error", component: string, msg: string, fields: Record<string, unknown> = {}) {
        const levels = ["debug", "info", "warn", "error"];
        if (closed || levels.indexOf(level) < levels.indexOf(cfg.hub.logging.level))
            return;
        const seen = new WeakSet<object>();
        const line = JSON.stringify({ ...fields, ts: new Date().toISOString(), level, component, msg }, (key, v: unknown) => {
            if (/^(args|arguments|headers|env)$/i.test(key))
                return "[omitted]";
            if (/authorization|secret|password|passwd|cookie|code_verifier|api[_-]?key|token$|^code$/i.test(key))
                return "[redacted]";
            if (typeof v === "string")
                return clean(v);
            if (typeof v === "bigint")
                return String(v);
            if (v && typeof v === "object") {
                if (seen.has(v))
                    return "[circular]";
                seen.add(v);
                if (v instanceof Error)
                    return { name: v.name, message: v.message, stack: v.stack };
            }
            return v;
        }) + "\n";
        append(join(folder, "hub.log"), line);
        if (process.stderr.isTTY)
            process.stderr.write(line);
    }
    const line = (name: string, source: string, text: string) => append(join(serverDir, name + ".log"), new Date().toISOString() + " [" + source + "] " + clean(text) + "\n");
    function flush(name: string) { const w = limits.get(name); if (w) {
        clearTimeout(w.timer);
        limits.delete(name);
        if (w.dropped)
            line(name, "hub", "dropped " + w.dropped + " lines");
    } }
    function childLine(name: string, text: string) {
        if (closed)
            return;
        let w = limits.get(name);
        if (!w) {
            w = { count: 0, dropped: 0, timer: setTimeout(() => flush(name), 60000).unref() };
            limits.set(name, w);
        }
        if (++w.count <= cfg.hub.logging.child_lines_per_min)
            line(name, "stderr", text);
        else
            w.dropped++;
    }
    return Object.assign(write, { redact: clean, registerSecret: register, registerConfig, childLine, close() { for (const name of limits.keys())
            flush(name); closed = true; } });
}
export type Log = ReturnType<typeof logger>;
export function preparePrivateFile(path: string) {
    if (!existsSync(path)) {
        try {
            writeFileSync(path, "", { flag: "wx", mode: 0o600 });
        }
        catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST")
                throw e;
        }
    }
    if (!lstatSync(path).isFile())
        throw new Error("Expected a regular file: " + path);
    if (process.platform !== "win32")
        chmodSync(path, 0o600);
}
export const version = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version as string;
