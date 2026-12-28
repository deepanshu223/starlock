import test from "node:test";
import assert from "node:assert/strict";
import { catalog, find } from "../src/catalog/index.ts";

type Tools = Record<string, string>;
// Each server is its tools as name: description, with the prefix setting it would have in the config.
function names(servers: Record<string, { prefix?: boolean | string; tools: Tools }>) {
    const sources = Object.entries(servers).map(([name, s]) => [name, { name, state: "ready",
        server: { prefix: s.prefix ?? true, labels: { read: [], write: [] } },
        tools: Object.entries(s.tools).map(([tool, description]) => ({ name: tool, description, inputSchema: { type: "object" } })) }] as const);
    const all = catalog(new Map(sources) as never)();
    return (query: string) => find([...all.values()], query).map(e => e.name);
}

test("a server's name or its prefix finds that server's tools", () => {
    const q = names({ sample: { tools: { get_weather: "Report the weather", list_cities: "List cities" } }, notes: { tools: { save: "Save a note" } } });
    for (const query of ["sample", "sample__", "Sample"])
        assert.deepEqual(q(query), ["sample__get_weather", "sample__list_cities"], query);
    assert.deepEqual(q("sample__get_weather")[0], "sample__get_weather");
    assert.deepEqual(q("nothing"), []);
});

test("a query that only names a server lists that server's tools first, whatever other tools mention it", () => {
    // More tools elsewhere mention the tracker than a reply holds by default.
    const mentions = Object.fromEntries(Array.from({ length: 12 }, (_, i) => ["copy_" + String(i).padStart(2, "0"), "Copy a card to the tracker"]));
    const q = names({ board: { tools: { ...mentions, tracker_sync: "Sync cards" } }, tracker: { prefix: "tk_", tools: { list_issues: "List issues", add_issue: "Add an issue to the tracker" } } });
    const own = ["tk_add_issue", "tk_list_issues"];
    for (const query of ["tracker", "Tracker", "tracker__"]) {
        assert.deepEqual(q(query).slice(0, 3), [...own, "board__tracker_sync"], query);
        assert.equal(q(query).length, 15, "the other matches still follow");
    }
    assert.deepEqual(q("tk_"), ["tk_add_issue", "tk_list_issues"]);
    assert.deepEqual(q("tk_ tracker").slice(0, 2), own);
    // Any other word makes it an ordinary search, where the server's name only breaks ties.
    assert.equal(q("sync tracker")[0], "board__tracker_sync");
    assert.equal(q("copy tracker").indexOf("tk_list_issues"), 14);
});

test("words with inner capitals are found in any letter case, whole or in part, and count once", () => {
    const q = names({ misc: { tools: { open_issue: "Open a GitHub issue", run_script: "Run a PowerShell script", getStatus: "Current state", list_hubs: "List every hub" } } });
    for (const query of ["github", "GitHub", "GITHUB"])
        assert.equal(q(query)[0], "misc__open_issue", query);
    for (const query of ["powershell", "PowerShell"])
        assert.deepEqual(q(query), ["misc__run_script"], query);
    for (const query of ["getstatus", "getStatus", "GetStatus", "status"])
        assert.deepEqual(q(query), ["misc__getStatus"], query);
    assert.deepEqual(q("git"), ["misc__open_issue"]);
    assert.deepEqual(q("hub"), ["misc__list_hubs", "misc__open_issue"]);
    // Written either way, the word weighs the same: a tool that also matches another word stays ahead.
    const two = names({ a: { tools: { one: "GitHub" } }, b: { tools: { two: "GitHub mirror" } }, c: { tools: { three: "Git and hub words" } } });
    for (const query of ["github mirror", "GitHub mirror"])
        assert.equal(two(query)[0], "b__two", query);
    assert.deepEqual(two("github"), ["a__one", "b__two"]);
});

test("in a longer query, a match on a tool's own words outranks a match on its server's name alone", () => {
    const q = names({
        search: { tools: { delete_index: "Remove an index", list_jobs: "Show jobs", web_search: "Look something up" } },
        docs: { tools: { search_pages: "Look in the handbook", lookup: "Search the glossary", export: "Save a copy" } }
    });
    assert.deepEqual(q("search the handbook"), ["docs__search_pages", "search__web_search", "docs__lookup", "search__delete_index", "search__list_jobs"]);
    assert.deepEqual(q("search"), ["search__web_search", "search__delete_index", "search__list_jobs", "docs__search_pages", "docs__lookup"]);
    // Naming the server decides between tools that match equally well themselves.
    const same = names({ alpha: { tools: { add_comment: "" } }, zulu: { tools: { add_comment: "" } } });
    assert.deepEqual(same("zulu comment"), ["zulu__add_comment", "alpha__add_comment"]);
    assert.deepEqual(same("alpha comment"), ["alpha__add_comment", "zulu__add_comment"]);
});

test("custom and absent prefixes are found by server name, and a custom prefix by itself", () => {
    const q = names({ "weather-station": { prefix: "wx_", tools: { read_sensor: "Read a sensor" } }, tight: { prefix: "zz", tools: { getStatus: "Current status" } },
        bare: { prefix: false, tools: { ping_host: "Check a host" } }, GitHub: { tools: { list_forks: "List forks" } } });
    for (const query of ["wx_", "wx", "weather-station", "station"])
        assert.deepEqual(q(query), ["wx_read_sensor"], query);
    for (const query of ["zz", "tight"])
        assert.deepEqual(q(query), ["zzgetStatus"], query);
    assert.deepEqual(q("bare"), ["ping_host"]);
    for (const query of ["github", "GitHub", "GitHub__"])
        assert.deepEqual(q(query), ["GitHub__list_forks"], query);
});
