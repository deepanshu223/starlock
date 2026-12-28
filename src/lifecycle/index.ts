import type { Auth } from "../auth/index.ts";
import { makeBackend } from "../backends/index.ts";
import { type Config, type ServerConfig } from "../config/index.ts";
import { HubError, type State, type Tool } from "../contracts/index.ts";
import { classify, needsAttention, signInFailure } from "../errors/index.ts";
import type { Log } from "../runtime/index.ts";
export class Supervisor {
    readonly name: string;
    readonly cfg: Config;
    readonly auth: Auth;
    readonly log: Log;
    readonly listed: (tools: Tool[]) => void;
    state: State = "connecting";
    tools: Tool[];
    last_error: string | null = null;
    last_ok_at: string | null = null;
    next_retry_at: string | null = null;
    restarts = 0;
    private attempts = 0;
    private epoch = 0;
    private stopped = false;
    private timer?: NodeJS.Timeout;
    private flight?: Promise<void>;
    private reloading?: Promise<void>;
    private backend?: ReturnType<typeof makeBackend>;
    private probeFlight?: Promise<void>;
    private activeCalls = new Map<NonNullable<Supervisor["backend"]>, number>();
    private missedProbe?: ReturnType<typeof makeBackend>;
    private draining?: ReturnType<typeof makeBackend>;
    readonly failedTools = new Map<string, string>();
    private signInTools = new Set<string>();
    private authRevision = 0;
    private recentRestarts: number[] = [];
    private pendingLogin = false;
    private spawned = false;
    readonly own: (f: () => void) => () => void;
    constructor(name: string, cfg: Config, auth: Auth, log: Log, tools: Tool[], listed: (tools: Tool[]) => void, own: (f: () => void) => () => void) {
        this.own = own;
        this.name = name;
        this.cfg = cfg;
        this.auth = auth;
        this.log = log;
        this.tools = tools;
        this.listed = listed;
        if (this.server.disabled)
            this.state = "disabled";
    }
    get server(): ServerConfig { return this.cfg.servers[this.name]!; }
    private enter(to: State, reason?: string) {
        if (this.stopped && to !== "stopped")
            return;
        if (this.state !== to)
            this.log("info", "lifecycle", "state changed", { server: this.name, from: this.state, to });
        this.state = to;
        this.last_error = reason ?? null;
    }
    private arm(ms: number, fn: () => void) {
        clearTimeout(this.timer);
        if (!this.stopped)
            this.timer = setTimeout(fn, ms).unref();
    }
    private failed(e: unknown) {
        if (this.stopped)
            return;
        const error = classify(e);
        if (error.detail.class === "auth_required") {
            this.enter("auth_required", error.message);
            this.next_retry_at = null;
            if (this.auth.owner(this.name) !== "hub")
                this.arm(this.cfg.hub.lifecycle.backoff_max_s * 1000, () => void this.connect());
            return;
        }
        this.enter("backoff", this.log.redact(error.message).slice(0, 300));
        const l = this.cfg.hub.lifecycle;
        const ms = Math.min(l.backoff_max_s, l.backoff_initial_s * 2 ** Math.min(this.attempts++, 30) * (.8 + Math.random() * .4)) * 1000;
        this.next_retry_at = new Date(Date.now() + ms).toISOString();
        this.arm(ms, () => void this.connect());
    }
    connect(manual = false, backoffElapsed = false): Promise<void> {
        return this.reloading ?? this.startAttempt(manual, backoffElapsed);
    }
    private startAttempt(manual = false, backoffElapsed = false): Promise<void> {
        if (this.stopped)
            return Promise.resolve();
        if (this.flight)
            return this.flight;
        clearTimeout(this.timer);
        this.next_retry_at = null;
        const epoch = ++this.epoch, previous = this.backend;
        this.backend = undefined;
        this.missedProbe = this.draining = undefined;
        this.enter(this.server.disabled ? "disabled" : this.state === "ready" ? "reconnecting" : "connecting", this.server.disabled_reason);
        const run = async () => {
            await previous?.close();
            if (this.stopped || epoch !== this.epoch || this.server.disabled)
                return;
            if (this.server.command && this.spawned) {
                const now = Date.now();
                this.recentRestarts = this.recentRestarts.filter(at => at > now - 3600000);
                if (!manual && !backoffElapsed && this.recentRestarts.length >= this.cfg.hub.lifecycle.max_restarts_per_hour) {
                    this.enter("backoff", "Restart limit reached");
                    const wait = this.cfg.hub.lifecycle.backoff_max_s * 1000;
                    this.next_retry_at = new Date(now + wait).toISOString();
                    this.arm(wait, () => void this.connect(false, true));
                    return;
                }
                this.recentRestarts.push(now);
            }
            if (this.spawned)
                this.restarts++;
            this.spawned = true;
            const b = makeBackend(this.name, this.cfg, () => this.auth.access(this.name), (c, a, call) => this.auth.challenge(this.name, c, a, call), () => {
                if (this.backend === b && this.state === "ready" && !this.stopped) {
                    this.enter("reconnecting");
                    void this.connect();
                }
            }, this.own, line => this.log.childLine(this.name, line));
            this.backend = b;
            try {
                const tools = await b.connect();
                if (this.stopped || epoch !== this.epoch)
                    return;
                this.tools = tools;
                const listedNames = new Set(tools.map(t => t.name));
                for (const name of this.failedTools.keys()) if (!listedNames.has(name)) this.failedTools.delete(name);
                this.attempts = 0;
                this.last_ok_at = new Date().toISOString();
                this.enter("ready");
                this.arm(this.cfg.hub.lifecycle.probe_interval_s * 1000, () => void this.probe());
                try {
                    this.listed(tools);
                }
                catch {
                    this.log("warn", "catalog", "could not save tool snapshot", { server: this.name });
                }
            }
            catch (e) {
                if (this.backend === b)
                    this.backend = undefined;
                await b.close().catch(() => { });
                if (epoch === this.epoch && !this.stopped)
                    this.failed(e);
            }
        };
        const p = run().catch(e => {
            if (epoch === this.epoch)
                this.failed(e);
        }).finally(() => {
            if (this.flight === p)
                this.flight = undefined;
            if (this.pendingLogin) {
                this.pendingLogin = false;
                if (this.state === "auth_required" && !this.stopped)
                    void this.connect();
            }
        });
        this.flight = p;
        return p;
    }
    probe() {
        if (this.probeFlight)
            return this.probeFlight;
        const b = this.backend;
        if (!b || this.state !== "ready")
            return Promise.resolve();
        const p = (async () => {
            try {
                await b.probe();
                if (b !== this.backend || this.stopped || this.state !== "ready")
                    return;
                this.missedProbe = this.draining = undefined;
                this.last_ok_at = new Date().toISOString();
                this.arm(this.cfg.hub.lifecycle.probe_interval_s * 1000, () => void this.probe());
            }
            catch (e) {
                if (b !== this.backend || this.stopped || this.state !== "ready")
                    return;
                if (classify(e).detail.class === "auth_required") {
                    if (this.auth.owner(this.name) !== "hub")
                        this.failed(e);
                    else if (this.state === "ready")
                        this.arm(this.cfg.hub.lifecycle.probe_interval_s * 1000, () => void this.probe());
                }
                else if (this.activeCalls.get(b)) {
                    this.missedProbe = b;
                    this.arm(this.cfg.hub.lifecycle.probe_interval_s * 1000, () => void this.probe());
                }
                else
                    await this.connect();
            }
        })().finally(() => {
            if (this.probeFlight === p)
                this.probeFlight = undefined;
        });
        this.probeFlight = p;
        return p;
    }
    reload(apply: () => void) {
        if (this.stopped)
            throw new HubError("unavailable", "Hub is stopping");
        if (this.reloading)
            return this.reloading;
        ++this.epoch;
        clearTimeout(this.timer);
        const pending = this.flight, previous = this.backend;
        this.backend = undefined;
        this.enter("connecting");
        const task = (async () => {
            await previous?.close().catch(() => { });
            await pending;
            if (this.stopped)
                return;
            apply();
            this.auth.reset(this.name);
            await this.startAttempt(true);
        })().finally(() => { this.reloading = undefined; });
        this.reloading = task;
        return task;
    }
    authChanged(ready: boolean) {
        this.authRevision++;
        // A new token answers sign-in failures; other failures stay until their tool succeeds.
        if (ready) {
            for (const tool of this.signInTools)
                this.failedTools.delete(tool);
            this.signInTools.clear();
        }
        if (this.stopped || this.server.disabled)
            return;
        if (!ready) {
            clearTimeout(this.timer);
            this.enter("auth_required", "Sign in to " + this.name);
            return;
        }
        if (this.flight)
            this.pendingLogin = true;
        else if (this.state === "auth_required")
            void this.connect();
    }
    // `sending` runs after any wait for the connection, right before the request goes out. If it throws, nothing is sent.
    async call(tool: string, args: Record<string, unknown>, label: "read" | "write", answer?: { requestState?: string; inputResponses: Record<string, unknown> }, sending?: () => void) {
        const ready = this.reloading ?? this.flight;
        if (ready && (this.state === "connecting" || this.state === "reconnecting")) {
            const ms = this.cfg.hub.lifecycle.call_wait_ready_s * 1000;
            let t: NodeJS.Timeout | undefined;
            try {
                await Promise.race([ready, new Promise<void>(r => { t = setTimeout(r, ms).unref(); })]);
            }
            finally {
                clearTimeout(t);
            }
        }
        if (this.state === "auth_required")
            throw new HubError("auth_required", this.name + " needs sign-in", this.auth.fields(this.name));
        if (!this.backend || this.state !== "ready")
            throw new HubError("unavailable", this.name + " is " + this.state, { retryable: "yes", hint: "Use hub_status to inspect the connection" });
        const b = this.backend, revision = this.authRevision;
        if (this.draining === b)
            throw new HubError("unavailable", "Checking backend after both a call deadline and a missed probe", { retryable: "yes" });
        sending?.();
        this.activeCalls.set(b, (this.activeCalls.get(b) ?? 0) + 1);
        try {
            try {
                const result = await b.call(tool, args, answer);
                if (result.isError) {
                    const body = result.content.filter(c => c.type === "text").map(c => c.text).join(" ");
                    // A tool's own error result is that tool's answer; it never changes the backend's state.
                    throw Object.assign(new HubError("upstream_error", body || "Backend tool returned an error"), { answered: true });
                }
                if (b === this.backend && revision === this.authRevision) {
                    this.failedTools.delete(tool);
                    this.signInTools.delete(tool);
                }
                return result;
            } finally {
                const left = this.activeCalls.get(b)! - 1;
                if (left) this.activeCalls.set(b, left);
                else {
                    this.activeCalls.delete(b);
                    if (this.draining === b) void this.probe();
                }
            }
        }
        catch (e) {
            let err = classify(e);
            if (err.detail.class === "hub_error")
                err = new HubError("upstream_error", "The backend's reply could not be used: " + (e instanceof Error ? e.message : String(e)));
            err.sent = true;
            err.detail.message = this.log.redact(err.message).replace(/\s+/g, " ").slice(0, 300);
            if (b === this.backend && !this.stopped) {
                if (revision === this.authRevision && needsAttention(err)) {
                    this.failedTools.set(tool, err.detail.class);
                    if (signInFailure(err))
                        this.signInTools.add(tool);
                    else
                        this.signInTools.delete(tool);
                }
                // A missed ping alone says little about a busy server. If a real
                // call also times out, let existing calls finish, then verify it.
                // This leaves an idle verification point even under constant load.
                if (err.detail.class === "timeout" && this.missedProbe === b) {
                    this.draining = b;
                    if (!this.activeCalls.has(b)) void this.probe();
                }
                if (err.detail.class === "auth_required") {
                    // One tool's 401 may be that tool's permission alone. A ping decides whether the connection lost its login.
                    void this.probe();
                    Object.assign(err.detail, this.auth.fields(this.name));
                }
                else if (err.detail.class === "transport") {
                    const recovery = this.probe();
                    if (label === "read")
                        await recovery;
                }
            }
            throw err;
        }
    }
    async close(budget?: number) {
        this.stopped = true;
        ++this.epoch;
        clearTimeout(this.timer);
        this.enter("stopped");
        const b = this.backend;
        this.backend = undefined;
        await b?.close(budget).catch(() => { });
        await this.flight;
        await this.reloading;
    }
}
