import { mkdirSync } from "node:fs";
import { performance } from "node:perf_hooks";
import type { Config } from "./config/index.ts";
import { runCli } from "./doors/cli/index.ts";
import { shutdownWithin } from "./runtime/shutdown.ts";
import { logger, version } from "./runtime/index.ts";
import { openArchive } from "./archive/index.ts";
import { openAuth } from "./auth/index.ts";
import { oauthProtocol } from "./backends/oauth-protocol.ts";
import { Supervisor } from "./lifecycle/index.ts";
import { catalog } from "./catalog/index.ts";
import { makeCalls } from "./calls/index.ts";
import { operations } from "./ops/index.ts";
import { mcp, makeReplies } from "./doors/mcp/index.ts";
import { listen } from "./doors/http/index.ts";
export async function serve(cfg: Config) {
    if (process.platform !== "win32")
        process.umask(0o077);
    mkdirSync(cfg.hub.data_dir, { recursive: true, mode: 0o700 });
    mkdirSync(cfg.hub.output.dir, { recursive: true, mode: 0o700 });
    const log = logger(cfg), archive = openArchive(cfg, msg => log("warn", "archive", msg)), servers = new Map<string, Supervisor>();
    let auth;
    try {
        auth = openAuth(cfg, oauthProtocol, (n, ready) => {
            calls.invalidate(n);
            servers.get(n)?.authChanged(ready);
        }, log.registerSecret);
    }
    catch (e) {
        archive.close();
        throw e;
    }
    const children = new Set<() => void>();
    function own(kill: () => void) { children.add(kill); return () => { children.delete(kill); }; }
    const active = new Set<Promise<unknown>>();
    for (const name of Object.keys(cfg.servers)) {
        const s: Supervisor = new Supervisor(name, cfg, auth, log, archive.snapshot(name), rows => {
            tools.update(s);
            archive.saveSnapshot(name, rows, [...tools().values()].filter(e => e.server === s).map(e => e.name));
        }, own);
        servers.set(name, s);
    }
    const tools = catalog(servers, archive.owners());
    const calls = makeCalls(cfg, archive, tools, msg => log("warn", "calls", msg), (msg, fields) => log("info", "approvals", msg, fields)), dispatch = operations(cfg, servers, tools, archive, calls, version);
    const run: typeof dispatch = async (name, args, ctx) => {
        const started = performance.now();
        const request = dispatch(name, args, ctx);
        active.add(request);
        let result;
        try {
            result = await request;
        }
        finally {
            active.delete(request);
        }
        log("info", "ops", "operation completed", { op: result.op, request_id: result.request_id, ok: result.ok,
            tool: result.tool, label: result.label, entry_id: result.entry_id, size_bytes: result.size_bytes,
            reused: Boolean(result.reused), latency_ms: Math.round(performance.now() - started) });
        return result;
    };
    let listener;
    try {
        // A client the archive cannot remember simply gets the approval page; it never breaks initialize or a call.
        const replies = makeReplies(), clients = {
            remember(s: string, c: unknown, name: string) {
                try { archive.rememberClient(s, c, name); }
                catch { log("warn", "mcp", "Could not remember a client that shows forms; it will get approval pages instead"); }
            },
            get(s: string) {
                try { return archive.client(s); }
                catch { return undefined; }
            }
        };
        listener = await listen(cfg, auth, { get: id => calls.approvals.get(id), answer: (id, answers) => calls.approvals.answer(id, answers) }, replies.settle, version,
            (req, res, body) => mcp(req, res, body, version, run, clients, replies, cfg.hub.approvals.timeout_s * 1000));
    }
    catch (e) {
        auth.close();
        archive.close();
        throw e;
    }
    const http = listener;
    const maintenance = (fn: () => void|Promise<void>) => {
        try {
            void Promise.resolve(fn()).catch(()=>log("warn","archive","archive maintenance failed"));
        }
        catch {
            log("warn", "archive", "archive maintenance failed");
        }
    };
    maintenance(archive.sweep);
    const sweep = setInterval(() => maintenance(archive.sweep), cfg.hub.archive.sweep_interval_min * 60000).unref();
    const optimize = setInterval(() => maintenance(archive.optimize), cfg.hub.archive.optimize_interval_h * 3600000).unref();
    let wall = Date.now(), mono = performance.now();
    const wake = setInterval(() => {
        const w = Date.now(), m = performance.now();
        if ((w - wall) - (m - mono) > 30000)
            for (const s of servers.values()) {
                if (s.state === "backoff")
                    void s.connect();
                else if (s.state === "ready")
                    void s.probe();
            }
        wall = w;
        mono = m;
    }, 5000).unref();
    for (const s of servers.values())
        void s.connect();
    log("info", "main", "starlock started", { port: cfg.hub.server.port, version, servers: servers.size, config_hash: cfg.hash });
    let shutdown: Promise<void> | undefined, storesClosed = false;
    const force = () => { http.closeAllConnections(); for (const kill of children) {
        try {
            kill();
        }
        catch {
            log("error", "main", "Failed to terminate a backend tree");
        }
    } };
    const closeStores = () => { if (storesClosed)
        return; storesClosed = true; try {
        auth.close();
    }
    finally {
        try {
            archive.close();
        }
        finally {
            log.close();
        }
    } };
    return { force, close(reason = "requested") {
            if (shutdown)
                return shutdown;
            clearInterval(sweep);
            clearInterval(optimize);
            clearInterval(wake);
            const budget = cfg.hub.lifecycle.shutdown_deadline_s * 1000;
            let stage = "http";
            log("info", "main", "shutdown started", { reason });
            shutdown = shutdownWithin(budget, async (remaining) => {
                const drained = new Promise<void>(resolve => http.close(() => resolve()));
                const timer = setTimeout(() => http.closeAllConnections(), budget * .4);
                try {
                    await drained;
                }
                finally {
                    clearTimeout(timer);
                }
                stage = "backends";
                const time = Math.min(cfg.hub.lifecycle.close_timeout_s * 1000, Math.max(0, remaining() - Math.min(1000, budget * .1)));
                await Promise.allSettled([...servers.values()].map(s => s.close(time)));
                stage = "calls";
                await Promise.allSettled([...active]);
            }, () => { log("error", "main", "shutdown forced", { reason, stage }); force(); }).then(() => {
                log("info", "main", "shutdown complete", { reason });
            }).finally(closeStores);
            return shutdown;
        } };
}
export async function startService(config: Config) {
    const hub = await serve(config);
    let stopping = false;
    process.once("exit", hub.force);
    function stop(signal: NodeJS.Signals) {
        if (stopping) {
            hub.force();
            process.exit(1);
        }
        stopping = true;
        void hub.close("signal " + signal).then(() => {
            process.off("SIGINT", stop);
            process.off("SIGTERM", stop);
            process.off("exit", hub.force);
        }, () => { hub.force(); process.exit(1); });
    }
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
}
export const main = (argv: string[]) => runCli(argv, startService);
if (import.meta.main)
    process.exitCode = await main(process.argv.slice(2));
