# Starlock Hub

Connect your MCP servers once and use them from your agents and your terminal. Clients see eight hub tools regardless of how many backend tools you connect. An agent can look up a backend tool, call it by name, and hand you an archive entry ID. You can fetch that result in another client without calling the backend again.

[Configuration](docs/configuration.md) · [Troubleshooting](docs/troubleshooting.md) · [MIT license](LICENSE)

## Try a call and fetch the result

From the source checkout, install the dependencies with Node.js 26 or later. Start the bundled weather example in one terminal:

```sh
npm ci
node bin/starlock.js serve examples/local.json
```

Leave it running. This [example](examples/local.json) uses simulated weather, needs no account or API key, and keeps its data in `.local/starlock/`. If PowerShell blocks the npm script, use `npm.cmd ci`.

In a second terminal in the same checkout, run `node bin/starlock.js status sample --config examples/local.json`. Once the sample reports `ready`, find and call its tool:

```sh
node bin/starlock.js find weather --config examples/local.json
node bin/starlock.js call sample__get_weather --arg city=Pune --arg country=IN --scope demo --config examples/local.json
```

The second command returns JSON with `ok: true`, the weather data, and a numeric `entry_id`. To read it back, replace `ID` below with that number:

```sh
node bin/starlock.js fetch ID --view original --config examples/local.json
```

To use the same hub from an agent, add `http://127.0.0.1:57385/mcp` as a **Streamable HTTP** MCP server in your client. Try: **“Fetch archive entry ID from the hub and tell me the wind speed.”** Give it the same number the terminal printed. Stop the hub with Ctrl+C when you're finished.

With a local npm package installation, use `starlock` (or `starlock.cmd` on Windows) in place of `node bin/starlock.js`. Run `starlock --help` to see all commands. To try real backends, see the [public MCP example](examples/public-mcps.json) or [configure your own](docs/configuration.md).

## What clients see

| Task | MCP tools | Terminal commands |
|---|---|---|
| Browse servers, find a backend tool, inspect its arguments | `list_tools`, `hub_find_tools`, `hub_describe_tool` | `tools`, `find`, `describe` |
| Run a backend tool | `call_tool` | `call` |
| Search and fetch stored responses | `hub_search`, `hub_fetch` | `search`, `fetch` |
| Inspect or reconnect a backend | `hub_status`, `hub_reconnect` | `status`, `reconnect`, `reload` |

Large results can come back as a summary or outline. Use a scope when you want even a small successful result saved. On a stored entry, `raw` gives the payload; `original` gives the full result as received by the MCP SDK, including ordered content blocks. It is not a recording of the network bytes. Older entries may have only the saved payload. Stored responses can expire or be evicted.

## Trust and compatibility

The hub is for **one trusted user on one machine**. A process that can reach its loopback listener can call configured tools with the upstream account’s permissions. A host that approves the generic `call_tool` has not established per-tool write approvals. The hub encrypts its OAuth credentials; **the response archive and output files are not encrypted by the hub**. Choose a data directory accessible only to the people who should see those results.

The verified interoperability baseline is MCP `2025-11-25`, with Streamable HTTP between client and hub and stdio, Streamable HTTP, or legacy SSE upstream. The hub proxies tools; it preserves resource links in results but does not proxy MCP resource or prompt methods. The preview has been tested with Node 26.1 on Windows 10 and Ubuntu under WSL, including installation of the packed CLI. macOS is a CI target and has not yet been verified.

## Credits

The idea of putting many backend tools behind a few hub tools follows Luc Verdier’s MIT-licensed [mcp-meta-hub](https://github.com/verdier/mcp-meta-hub). [rtk](https://github.com/rtk-ai/rtk) informed the approach to compact output. This implementation uses the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).
