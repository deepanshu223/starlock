import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
export function generateFixtures(dir: string) {
    mkdirSync(dir, { recursive: true });
    function file(name: string, content: unknown) { writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n"); }
    const range = (n: number) => Array.from({ length: n }, (_, i) => i);
    const phrase = "An invented record for the fixture. ";
    const prose = (n: number) => phrase.repeat(Math.ceil(n / phrase.length)).slice(0, n);
    const hash = (i: number) => createHash("sha256").update("starlock-fixture:" + i).digest("hex").slice(0, 40);
    file("tracker-search.json", { issues: range(50).map(i => ({ id: hash(i), key: "ISS-" + i,
            fields: { summary: "Review sample " + i, status: { name: i % 2 ? "open" : "closed" }, priority: { name: "normal" }, assignee: { name: "Person " + i % 7 } },
            self: "https://tracker.example.com/items/" + i })), total: 100, nextPageToken: hash(50) });
    for (const kb of [20, 56]) {
        const item = { key: "ISS-1", fields: { description: "", comments: ["Sample comment"] } };
        item.fields.description = prose(kb * 1024 - Buffer.byteLength(JSON.stringify(item, null, 2) + "\n"));
        file("tracker-record-" + kb + "k.json", item);
    }
    file("chat-history.json", { messages: range(200).map(i => ({ id: i, text: "Message " + i, reactions: [{ name: "like", count: i % 3 }] })), has_more: false, response_metadata: { next_cursor: "" } });
    file("files-list.csv", "name,notes,owner\r\n" + range(100).map(i => '"sample,' + i + '","first line\nsecond ""quoted"" line",' + (i % 10 < 3 ? "" : "team")).join("\r\n") + "\r\n");
    file("events.ndjson", range(300).map(i => JSON.stringify({ id: i, event: "event-" + i % 7 })).join("\n") + "\n");
    file("doc.md", range(12).map(i => { const h = "# Topic " + (i + 1) + "\n\n"; return h + prose(5120 - h.length - 2) + "\n\n"; }).join(""));
    file("wrapped.json", { result: { report: { metrics: range(9).map(i => ({ name: "metric-" + i, value: prose(4200) })), details: prose(4300) } } });
    file("error-page.html", "<!doctype html><html><title>503 Service Unavailable</title><p>Fixture proxy unavailable.</p></html>");
    file("login-page.html", "<!doctype html><html><title>Sign in</title><form><input name=username></form></html>");
    file("unicode.json", { text: "é中🌳\n".repeat(1024) });
}
if (import.meta.main)
    generateFixtures(fileURLToPath(new URL("../test/fixtures/shaping/", import.meta.url)));
