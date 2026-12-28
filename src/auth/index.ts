import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import type { OAuthTokens, OAuthClientInformationMixed, AuthorizationServerMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthProtocol } from "../contracts/oauth.ts";
import { type Config, trustedUrl } from "../config/index.ts";
import { HubError, hash } from "../contracts/index.ts";
import { preparePrivateFile } from "../runtime/index.ts";
type Registration = {
    client: OAuthClientInformationMixed;
    issuer: string;
    metadata?: AuthorizationServerMetadata;
    redirect: string;
};
type Tokens = {
    tokens: OAuthTokens;
    issued: number;
    registration: Registration;
};
export function openAuth(cfg: Config, wire: OAuthProtocol, changed: (name: string, ready: boolean) => void, register: (v: unknown) => void = () => { }) {
    const file = join(cfg.hub.data_dir, "tokens.db");
    if (existsSync(file) && statSync(file).size) {
        const check = new DatabaseSync(file, { readOnly: true });
        try {
            if (!check.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hub_secrets'").get())
                throw new Error("This data directory contains a different token store; set hub.data_dir to a fresh directory");
        }
        finally {
            check.close();
        }
    }
    preparePrivateFile(file);
    const db = new DatabaseSync(file);
    db.exec("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS hub_secrets (server TEXT, kind TEXT, value TEXT NOT NULL, PRIMARY KEY(server,kind))");
    const jobs = new Map<string, Promise<string | null>>(), timers = new Map<string, NodeJS.Timeout>(), epochs = new Map<string, number>(), challenges = new Map<string, URL>();
    const pending = new Map<string, {
        name: string;
        reg: Registration;
        resource: string;
        verifier: string;
        expires: number;
        epoch: number;
    }>();
    const failures = new Map<string, {
        error: string;
        attempt: number;
    }>();
    const rejected = new Set<string>(), signIns = new Map<string, number>();
    const active = new AbortController();
    let closed = false;
    let encryptionKey: Buffer | undefined;
    function key() {
        if (encryptionKey)
            return encryptionKey;
        const fromEnv = cfg.env[cfg.hub.oauth.key_env], path = join(cfg.hub.data_dir, ".key");
        let k: Buffer;
        if (fromEnv)
            k = Buffer.from(fromEnv, /^[\da-f]{64}$/i.test(fromEnv) ? "hex" : "base64");
        else {
            if (!existsSync(path)) {
                try {
                    writeFileSync(path, randomBytes(32).toString("base64"), { flag: "wx", mode: 0o600 });
                }
                catch (e) {
                    if ((e as NodeJS.ErrnoException).code !== "EEXIST")
                        throw e;
                }
            }
            k = Buffer.from(readFileSync(path, "utf8").trim(), "base64");
        }
        if (k.length !== 32)
            throw new HubError("hub_error", "The OAuth encryption key must contain 32 bytes");
        return encryptionKey = k;
    }
    function binding(n: string) { const s = cfg.servers[n]; return hash(JSON.stringify([n, s?.url, s?.oauth?.client_id, s?.oauth?.authorization_server])); }
    function save(n: string, kind: string, data: unknown) {
        const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key(), iv);
        cipher.setAAD(Buffer.from(binding(n) + kind));
        const blob = Buffer.concat([iv, cipher.update(JSON.stringify(data), "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
        db.prepare("INSERT OR REPLACE INTO hub_secrets VALUES (?,?,?)").run(n, kind, blob);
    }
    function read<T>(n: string, kind: string): T | undefined {
        const row = db.prepare("SELECT value FROM hub_secrets WHERE server=? AND kind=?").get(n, kind);
        if (!row)
            return;
        try {
            const b = Buffer.from(String(row.value), "base64"), c = createDecipheriv("aes-256-gcm", key(), b.subarray(0, 12));
            c.setAAD(Buffer.from(binding(n) + kind));
            c.setAuthTag(b.subarray(-16));
            return JSON.parse(Buffer.concat([c.update(b.subarray(12, -16)), c.final()]).toString("utf8"));
        }
        catch {
            return;
        }
    }
    const baseUrl = "http://" + (cfg.hub.server.host === "::1" ? "[::1]" : "127.0.0.1") + ":" + cfg.hub.server.port;
    const owner = (n: string) => cfg.servers[n]?.oauth && cfg.servers[n]?.auth_owner !== "upstream" ? "hub" : cfg.servers[n]?.auth_hint || cfg.servers[n]?.auth_owner === "upstream" ? "upstream" : "none";
    function check(n: string, epoch: number) {
        if (closed || epoch !== (epochs.get(n) ?? 0))
            throw new HubError("unavailable", "Connection changed during sign-in");
    }
    const limitedFetch = (url: string | URL, init: RequestInit = {}) => {
        if (!trustedUrl(String(url)))
            throw new HubError("bad_request", "OAuth endpoints must use HTTPS or loopback HTTP");
        return fetch(url, { ...init, redirect: "error", signal: AbortSignal.any([active.signal, AbortSignal.timeout(cfg.hub.lifecycle.connect_timeout_s * 1000), ...(init.signal ? [init.signal] : [])]) });
    };
    function schedule(n: string, when: number) {
        clearTimeout(timers.get(n));
        if (!closed)
            timers.set(n, setTimeout(() => {
                timers.delete(n);
                if (Date.now() < when)
                    schedule(n, when);
                else
                    void refresh(n).catch(() => { });
            }, Math.min(2 ** 31 - 1, Math.max(0, when - Date.now()))).unref());
    }
    function cancelTimer(n: string) { clearTimeout(timers.get(n)); timers.delete(n); }
    function permanent(n: string, code: string) {
        cancelTimer(n);
        rejected.delete(n);
        db.prepare("DELETE FROM hub_secrets WHERE server=? AND (kind='tokens' OR (kind='registration' AND ?))").run(n, Number(code === "invalid_client" && !cfg.servers[n]?.oauth?.client_id));
        failures.set(n, { error: code, attempt: 0 });
        changed(n, false);
    }
    function storeTokens(n: string, tokens: OAuthTokens, reg: Registration) {
        if (tokens.token_type.toLowerCase() !== "bearer")
            throw new HubError("upstream_error", "Unsupported OAuth token type");
        register(tokens.access_token);
        register(tokens.refresh_token);
        register(tokens.id_token);
        register(reg.client.client_secret);
        const issued = Date.now();
        save(n, "tokens", { tokens, issued, registration: reg });
        cancelTimer(n);
        rejected.delete(n);
        failures.delete(n);
        if (tokens.expires_in && tokens.refresh_token)
            schedule(n, issued + tokens.expires_in * 1000 * cfg.hub.oauth.refresh_fraction);
        changed(n, true);
    }
    function refresh(n: string): Promise<string | null> {
        const existing = jobs.get(n);
        if (existing)
            return existing;
        const epoch = epochs.get(n) ?? 0, r = read<Tokens>(n, "tokens");
        if (!r?.tokens.refresh_token)
            return Promise.resolve(null);
        const s = cfg.servers[n]!, reg = r.registration;
        if (s.oauth?.client_id)
            reg.client = { ...reg.client, client_id: s.oauth.client_id, client_secret: s.oauth.client_secret };
        const job = (async () => {
            try {
                const tokens = await wire.refreshAuthorization(reg.issuer, { metadata: reg.metadata, clientInformation: reg.client, refreshToken: r.tokens.refresh_token!, resource: s.url!, fetchFn: limitedFetch });
                check(n, epoch);
                storeTokens(n, { ...tokens, scope: tokens.scope ?? r.tokens.scope }, reg);
                return tokens.access_token;
            }
            catch (e) {
                check(n, epoch);
                const code = (e as {
                    errorCode?: string;
                })?.errorCode;
                if (code && ["invalid_grant", "invalid_client", "invalid_scope", "invalid_request", "unsupported_grant_type", "unauthorized_client"].includes(code)) {
                    permanent(n, code);
                    return null;
                }
                const attempt = (failures.get(n)?.attempt ?? 0) + 1;
                failures.set(n, { error: "network: token refresh failed", attempt });
                schedule(n, Date.now() + ([5, 30, 120][attempt - 1] ?? cfg.hub.lifecycle.backoff_max_s) * 1000);
                throw new HubError("transport", "Token refresh failed; the hub will try again");
            }
        })();
        jobs.set(n, job);
        void job.finally(() => {
            if (jobs.get(n) === job)
                jobs.delete(n);
        }).catch(() => { });
        return job;
    }
    function reset(n: string) {
        epochs.set(n, (epochs.get(n) ?? 0) + 1);
        jobs.delete(n);
        cancelTimer(n);
        rejected.delete(n);
        failures.delete(n);
        challenges.delete(n);
        for (const [state, p] of pending)
            if (p.name === n)
                pending.delete(state);
    }
    return {
        owner, url: (n: string) => baseUrl + "/auth/" + encodeURIComponent(n),
        fields(n: string) {
            const o = owner(n);
            return o === "hub" ? { auth_owner: o, auth_url: baseUrl + "/auth/" + n, hint: "Open the sign-in URL, then retry" } :
                { auth_owner: o, hint: cfg.servers[n]?.auth_hint ?? "Sign in with the backend and reconnect it" };
        },
        status(n: string) {
            const o = owner(n), r = o === "hub" ? read<Tokens>(n, "tokens") : undefined;
            const expiry = r?.tokens.expires_in ? new Date(r.issued + r.tokens.expires_in * 1000).toISOString() : null;
            return { owner: o, state: o !== "hub" ? "not_applicable" : failures.get(n)?.attempt ? "refresh_failing" : !r ? (failures.has(n) ? "invalid" : "missing") : rejected.has(n) || (expiry && Date.parse(expiry) <= Date.now()) ? "expired" : "ok", expires_at: expiry, last_refresh_error: failures.get(n)?.error ?? null };
        },
        challenge(n: string, www: string | null, access?: string, fromCall = false) {
            const u = /resource_metadata="([^"]+)"/i.exec(www ?? "")?.[1];
            if (u && trustedUrl(u))
                challenges.set(n, new URL(u));
            // A 401 on one tool call may be that tool's permission alone; only a connection-level 401 touches the login.
            if (!access || fromCall)
                return;
            const r = read<Tokens>(n, "tokens");
            if (!r || r.tokens.access_token !== access)
                return;
            // A refresh token is deleted only when the login provider rejects it.
            if (r.tokens.refresh_token) {
                rejected.add(n);
                // A token issued moments ago and rejected at once would be rejected again; refresh on the next attempt instead.
                if (Date.now() - r.issued >= 60000)
                    void refresh(n).catch(() => { });
            }
            else {
                permanent(n, "unauthorized");
            }
        },
        async access(n: string) {
            const r = read<Tokens>(n, "tokens");
            if (!r) {
                changed(n, false);
                return null;
            }
            register(r.tokens.access_token);
            register(r.tokens.refresh_token);
            register(r.tokens.id_token);
            register(r.registration.client.client_secret);
            if (rejected.has(n))
                return refresh(n);
            if (!r.tokens.expires_in)
                return r.tokens.access_token;
            const life = r.tokens.expires_in * 1000, age = Date.now() - r.issued;
            if (age >= life) {
                if (!r.tokens.refresh_token) {
                    permanent(n, "expired");
                    return null;
                }
                return refresh(n);
            }
            if (r.tokens.refresh_token && !timers.has(n))
                schedule(n, r.issued + life * cfg.hub.oauth.refresh_fraction);
            return r.tokens.access_token;
        },
        async login(n: string) {
            const s = cfg.servers[n];
            if (!s)
                throw new HubError("not_found", "Unknown server");
            if (s.disabled)
                throw new HubError("unavailable", n + " is disabled");
            if (owner(n) !== "hub")
                throw new HubError("bad_request", s.auth_hint ?? "This backend manages its own login");
            const epoch = epochs.get(n) ?? 0, resource = s.url!, oauth = s.oauth!, redirect = oauth.redirect_uri ?? baseUrl + "/auth/callback";
            const info = oauth.authorization_server ? { authorizationServerUrl: oauth.authorization_server, authorizationServerMetadata: await wire.discoverAuthorizationServerMetadata(oauth.authorization_server, { fetchFn: limitedFetch }) } :
                await wire.discoverOAuthServerInfo(resource, { resourceMetadataUrl: challenges.get(n), fetchFn: limitedFetch });
            const issuer = String(info.authorizationServerUrl), metadata = info.authorizationServerMetadata;
            if (!trustedUrl(issuer) || !metadata || ![metadata.authorization_endpoint, metadata.token_endpoint].every(v => typeof v === "string" && trustedUrl(v)))
                throw new HubError("upstream_error", "Incomplete or insecure OAuth discovery metadata");
            let cached = read<Registration>(n, "registration");
            let client = oauth.client_id ? { client_id: oauth.client_id, client_secret: oauth.client_secret } : cached?.issuer === issuer && cached.redirect === redirect ? cached.client : undefined;
            if (!client) {
                client = await wire.registerClient(issuer, { metadata, clientMetadata: { client_name: cfg.hub.oauth.client_name, redirect_uris: [redirect],
                        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }, fetchFn: limitedFetch });
            }
            check(n, epoch);
            const reg = { issuer, metadata, client, redirect };
            register(reg.client.client_secret);
            save(n, "registration", reg);
            const state = randomUUID(), flow = await wire.startAuthorization(issuer, { metadata, clientInformation: client, redirectUrl: redirect, state, scope: oauth.scopes?.join(" "), resource });
            check(n, epoch);
            for (const [k, p] of pending)
                if (p.expires <= Date.now())
                    pending.delete(k);
            const same = [...pending].filter(([, p]) => p.name === n);
            if (same.length >= 10)
                pending.delete(same[0]![0]);
            pending.set(state, { name: n, reg, resource, verifier: flow.codeVerifier, expires: Date.now() + cfg.hub.oauth.login_timeout_s * 1000, epoch });
            return flow.authorizationUrl.href;
        },
        async complete(q: URLSearchParams) {
            const state = q.get("state") ?? "", p = pending.get(state);
            pending.delete(state);
            if (!p || p.expires <= Date.now())
                throw new HubError("bad_request", "Expired or unknown sign-in; start again");
            if (q.has("error") || !q.get("code") || q.has("iss") && q.get("iss") !== p.reg.issuer)
                throw new HubError("bad_request", "Sign-in was not completed; start again");
            const tokens = await wire.exchangeAuthorization(p.reg.issuer, { metadata: p.reg.metadata, clientInformation: p.reg.client, resource: p.resource,
                authorizationCode: q.get("code")!, codeVerifier: p.verifier, redirectUri: p.reg.redirect, fetchFn: limitedFetch }).catch(e => {
                check(p.name, p.epoch);
                if (e?.errorCode === "invalid_client")
                    permanent(p.name, "invalid_client");
                throw e;
            });
            check(p.name, p.epoch);
            reset(p.name);
            storeTokens(p.name, tokens, p.reg);
            signIns.set(p.name, (signIns.get(p.name) ?? 0) + 1);
            return p.name;
        },
        /** How many sign-ins a person has completed since the hub started. A token refresh or a reload does not count. */
        signIns: (n: string) => signIns.get(n) ?? 0,
        reset,
        close() {
            closed = true;
            active.abort();
            for (const t of timers.values())
                clearTimeout(t);
            pending.clear();
            db.close();
        }
    };
}
export type Auth = ReturnType<typeof openAuth>;
