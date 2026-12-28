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
    // A word with inner capitals counts whole as well as in parts, so "github", "git" and "hub" all find GitHub.
    const plain = (text: string) => tokens(text.toLowerCase()), both = (text: string) => [...new Set([...tokens(text), ...plain(text)])];
    // Each word of the query scores once, by its better match: whole, or the average of its parts, less when only some match.
    const words = q.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(w => ({ whole: w.toLowerCase(), parts: tokens(w) })), named = words.map(w => w.whole);
    // Server names and prefixes match as whole words in any letter case, so "github" finds a server named GitHub.
    // A query that only names a server lists its tools first. Beside other words the name only breaks ties:
    // a server named like a common word must not push out tools that match themselves.
    return entries.filter(e => e.server.state !== "disabled").map(e => {
        const name = both(e.tool.name), desc = both(e.tool.description ?? "");
        const match = (w: string) => (name.includes(w) ? 10 : name.some(n => n.startsWith(w)) ? 6 : 0) + (desc.includes(w) ? 5 : 0);
        const inParts = (parts: number[]) => parts.reduce((sum, s) => sum + s, 0) / parts.length * parts.filter(s => s > 0).length / parts.length;
        const score = words.reduce((sum, w) => sum + Math.max(match(w.whole), inParts(w.parts.map(match))), 0);
        const home = plain(e.server.name + " " + e.name.slice(0, e.name.length - e.tool.name.length));
        const server = named.filter(w => home.includes(w)).length;
        return { e, score, server, first: server > 0 && server === named.length };
    }).filter(x => x.score > 0 || x.server > 0).sort((a, b) => Number(b.first) - Number(a.first) || b.score - a.score || b.server - a.server || Number(b.e.available) - Number(a.e.available) || a.e.name.localeCompare(b.e.name)).map(x => x.e);
}
