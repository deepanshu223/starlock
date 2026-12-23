import { glob, opsNames, type Tool, type Label } from "../contracts/index.ts";
import type { ServerConfig } from "../config/index.ts";
import type { State } from "../contracts/index.ts";
type CatalogSource = {
    name: string;
    state: State;
    server: ServerConfig;
    tools: Tool[];
};
export function catalog<T extends CatalogSource>(servers: ReadonlyMap<string, T>, previous: ReadonlyMap<string, string> = new Map()) {
    const all = new Map<string, {
        name: string;
        tool: Tool;
        server: T;
        label: Label;
        summary: string;
        required: string[];
        available: boolean;
    }>();
    const conflicts = new Map<string, {
        name: string;
        owner: string;
    }[]>();
    const prefixOf = (x: T) => x.server.prefix === true ? x.name + "__" : x.server.prefix || "";
    // Every configured prefix belongs to its own server: a server with a shorter or no prefix cannot take its names.
    function reservedFor(s: T, name: string) {
        const own = prefixOf(s).length;
        let owner: T | undefined;
        for (const o of servers.values()) {
            const p = prefixOf(o);
            if (o !== s && p.length > own && name.startsWith(p) && (!owner || p.length > prefixOf(owner).length))
                owner = o;
        }
        return owner?.name;
    }
    function update(s: T, restoreOnly = false) {
        const found: {
            name: string;
            owner: string;
        }[] = [];
        const seen = new Set<string>();
        for (const tool of s.tools) {
            if (!tool || typeof tool.name !== "string" || !tool.name)
                continue;
            const name = (s.server.prefix === true ? s.name + "__" : s.server.prefix || "") + tool.name;
            if (restoreOnly && previous.get(name) !== s.name)
                continue;
            if (seen.has(name))
                continue;
            seen.add(name);
            const current = all.get(name);
            const owner = (opsNames as readonly string[]).includes(name) ? "hub" : reservedFor(s, name) ?? (current && current.server !== s ? current.server.name : undefined);
            if (owner) {
                found.push({ name, owner });
                continue;
            }
            const matches = (patterns: string[]) => patterns.some(p => glob(p, tool.name));
            const label = matches(s.server.labels.write) ? "write" : matches(s.server.labels.read) ? "read" : tool.annotations?.readOnlyHint === true ? "read" : "write";
            const required = Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required.filter((v): v is string => typeof v === "string") : [];
            all.set(name, { name, tool, server: s, label, summary: (tool.description ?? "").replace(/\s+/g, " ").split(/(?<=[.!?])\s+/)[0]!.slice(0, 160), required, get available() { return s.state === "ready"; } });
        }
        for (const [name, entry] of all)
            if (entry.server === s && !seen.has(name))
                all.delete(name);
        conflicts.set(s.name, found);
    }
    // Seed surviving winners first; config order only decides previously unseen names.
    for (const s of servers.values())
        update(s, true);
    for (const s of servers.values())
        update(s);
    return Object.assign(() => all, { update, conflicts: (name: string) => conflicts.get(name) ?? [] });
}
type Registry = ReturnType<typeof catalog>;
export type Catalog = (() => ReturnType<Registry>) & Pick<Registry, "conflicts">;
export type CatalogEntry = ReturnType<Catalog> extends Map<string, infer T> ? T : never;
export const brief = (e: CatalogEntry) => ({ name: e.name, summary: e.summary, required: e.required, label: e.label, available: e.available, ...(!e.available ? { server_state: e.server.state } : {}) });
export function tokens(text: string) { return text.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean); }
export function find(entries: CatalogEntry[], q: string) {
    const words = tokens(q);
    return entries.filter(e => e.server.state !== "disabled").map(e => {
        const name = tokens(e.tool.name), desc = tokens(e.tool.description ?? "");
        const score = words.reduce((sum, w) => sum + (name.includes(w) ? 10 : name.some(n => n.startsWith(w)) ? 6 : 0) + (desc.includes(w) ? 5 : 0), 0);
        return { e, score };
    }).filter(x => x.score > 0).sort((a, b) => b.score - a.score || Number(b.e.available) - Number(a.e.available) || a.e.name.localeCompare(b.e.name)).map(x => x.e);
}
