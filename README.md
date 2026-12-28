<div align="center">

# Starlock Hub

**One place for your MCP servers. Every agent, and your terminal, shares the same connections and the same saved results.**

[Get started](#get-started) · [How it works](#how-it-works) · [Approvals](#when-a-server-asks-you-first) · [Documentation](#documentation)

</div>

Starlock Hub runs on your own machine. You list your MCP servers once, in one file, and point each client at one local address. Claude Code, Codex and any other MCP client then use the same signed-in connections, and a large result, or any result you ask to keep, is saved where you, or another agent, can open it again without asking the service twice.

When a server wants a person to approve an action before it runs, the question reaches you: in your client's own dialog, or on a page the hub serves on your machine. The model never answers it for you.

## Get started

Starlock Hub needs [Node.js](https://nodejs.org) 26 or later.

```sh
npm install -g starlock
```

This installs the `starlock` command. To run from a checkout of this repository instead, run `npm ci` once and use `node bin/starlock.js` wherever these pages say `starlock`. In PowerShell, use `npm.cmd` if the `npm` script is blocked, and `starlock.cmd` if the `starlock` one is.

### Try it with the bundled example

The [example config](examples/local.json) connects one local server: a simulated weather service that needs no account or key. From a checkout, start it in one terminal and leave it running:

```sh
node bin/starlock.js serve examples/local.json
```

The hub listens at `http://127.0.0.1:57385/mcp` and keeps its data in `.local/starlock/` beside the examples. In a second terminal, wait for the server to report `ready`, then find its tool and call it:

```sh
node bin/starlock.js status sample --config examples/local.json
node bin/starlock.js find weather --config examples/local.json
node bin/starlock.js call sample__get_weather --arg city=Lisbon --arg country=PT --scope demo --config examples/local.json
```

`find` returns one tool, `sample__get_weather`: the server's name, two underscores, then the tool's own name. The call returns `ok: true`, the weather, and an `entry_id`. That number identifies the saved result. A result this small is normally not kept, but `--scope demo` asks the hub to keep everything under that name, so this one is saved however small it is. Read it back, replacing `ID` with the number you were given:

```sh
node bin/starlock.js fetch ID --view original --config examples/local.json
```

### Use it from an agent

Add the hub to your client as a Streamable HTTP server. For Claude Code:

```sh
claude mcp add --transport http starlock http://127.0.0.1:57385/mcp
```

Then ask: **"Fetch archive entry ID from the hub and tell me the wind speed."** The agent reads the result your terminal saved, without calling the weather server again. [Connect your clients](docs/clients.md) covers Codex and other clients.

Stop the hub with Ctrl+C. To connect real servers, start from the [public example](examples/public-mcps.json), which reaches three documentation and data services that need no account, or write a [configuration](docs/configuration.md) of your own.

## How it works

**One address, eight tools.** Whatever you connect, a client sees the same eight hub tools. An agent finds a backend tool by keyword with `hub_find_tools`, inspects its arguments with `hub_describe_tool`, and runs it with `call_tool` under its prefixed name, such as `learn__microsoft_docs_search`. `list_tools` browses by server, `hub_search` and `hub_fetch` work with saved results, and `hub_status` and `hub_reconnect` look after the connections. The same operations are terminal commands: `find`, `describe`, `call`, `tools`, `search`, `fetch`, `status`, `reconnect`. An agent's tool list stays small, and every client gets the same view.

**Results are saved and shared.** A large result comes back as a compact summary or outline together with an `entry_id`. Any client, or the terminal, can fetch that entry later in the view it needs: the summary, the raw payload, the complete result as the server sent it, or a snippet around a search term. Saved results are searchable, can be grouped under a scope, and expire after seven days by default.

**Reads are reused; writes never are.** A read made again with the same arguments inside the reuse window, an hour by default, is answered from the archive. A write is always sent and never retried on its own. When a write's outcome is uncertain, after a timeout for example, the result says `write_may_have_applied`, and the hub stops reusing that server's reads for a while so that your check sees the live state.

**Any MCP server.** Backends can be local programs over stdio, remote servers over Streamable HTTP, or older remote servers over SSE. The hub can manage OAuth sign-in for remote servers and stores the tokens encrypted. Local programs run in their own process group, or in a Windows job object, so nothing is left behind when the hub stops.

The [usage guide](docs/usage.md) goes through each of these in detail.

## When a server asks you first

Some servers ask a person to approve an action before running it: sending a message, changing a shared record, sometimes even reading private data. Starlock Hub passes that question to you and acts only on your answer.

If your client can show forms, the question appears in its own dialog during the call, and the agent receives the real result once you answer. Otherwise the agent is given a link to a page on your machine, `http://127.0.0.1:PORT/approve/ID`, where you see which server is asking, the exact arguments it will receive and the server's message, and answer there. Each approval runs the call once, and the agent fetches the outcome by its `approval_id`. Pending approvals expire after ten minutes by default; `starlock approvals` lists them with their links.

The [approvals guide](docs/approvals.md) explains both paths, what a decline means, and what the page does and does not protect against.

## Who can use your hub

The hub is for one person on one machine. It listens only on the loopback address, so nothing reaches it from the network. Any program running on your machine can call it, though, and a call runs with the permissions of the account you signed in with. Treat the hub as you would your own shell.

Your client asks for permission to use `call_tool`. Once you allow it without being asked again, that permission covers every backend tool behind the hub. Where a server asks for approval itself, the hub makes sure a person answers, but its approval page cannot tell your browser from another program on the same machine. OAuth credentials are encrypted; saved results and output files are not. Keep the data folder where only you can read it.

[SECURITY.md](SECURITY.md) has the trust model in full and tells you how to report a problem privately.

## Works with

| | Tried | Notes |
|---|---|---|
| Clients | Claude Code 2.1.354, Codex 0.174.0 | Both connect over Streamable HTTP. Claude Code shows approval forms in its own dialog. Codex does so when its approval policy lets MCP prompts through, and otherwise receives the page link. See [Connect your clients](docs/clients.md). |
| Servers | Local stdio programs; Streamable HTTP servers speaking MCP 2026-07-28 or 2025-11-25; legacy SSE servers | Tried with the bundled example, Microsoft Learn, DeepWiki, NASA Earthdata, and a remote server that requires sign-in and asks for approval before it acts. Approval forms reach you from servers that ask in the MCP 2026-07-28 way; see the limitations below. |
| Platforms | Windows 10 and Ubuntu under WSL, with Node.js 26.1 | macOS runs the full check in CI and has not been tried by hand. |

The hub speaks MCP 2025-11-25 to its clients. To Streamable HTTP servers it speaks 2026-07-28 first and uses the older handshake when a server needs it.

## Known limitations

- Tools only. MCP resources and prompts are not proxied; resource links inside results are preserved.
- Clients that speak only MCP 2026-07-28 have not been tested against the hub's endpoint.
- Approvals work with servers that ask in the MCP 2026-07-28 way, by answering the call with a form. A server that asks with a request of its own in the middle of a call is not supported yet; that call fails with the server's own error, and no form or page appears.
- Approval requests that send you to a website are always handled on the hub's page, never in a client dialog.
- Pending approvals are forgotten when the hub restarts. While a form is open in a client, that call stays open for up to the approval timeout; a client that gives up sooner loses the reply, though the approval stays listed.
- Any local program can submit the approval page. The page protects against mistakes and other websites, not against software on your own machine.
- Saved results and output files are not encrypted; OAuth credentials are.
- Some providers do not register OAuth clients automatically. For those you create a client with the provider and give the hub its ID and secret.
- Only MCP servers can be backends. A plain command-line tool is not one.
- macOS is covered by CI only.

## Documentation

| Page | What it covers |
|---|---|
| [Using Starlock Hub](docs/usage.md) | Everyday use from a client and from the terminal: results, the archive, reuse, sign-in, health. |
| [Configuration](docs/configuration.md) | The config file, every server and hub setting, and their defaults. |
| [Connect your clients](docs/clients.md) | Claude Code, Codex and other MCP clients, and how each shows approvals. |
| [Approvals](docs/approvals.md) | When a server asks you before acting. |
| [Troubleshooting](docs/troubleshooting.md) | What to check when something does not work. |
| [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) | Reporting, releases, and working on the code. |

## Feedback

[Share an idea or report a problem](https://github.com/deepanshu223/starlock/issues). Keep credentials, account data and saved results out of public reports.

## Credits

The idea of putting many backend tools behind a few hub tools follows Luc Verdier's MIT-licensed [mcp-meta-hub](https://github.com/verdier/mcp-meta-hub). [rtk](https://github.com/rtk-ai/rtk) informed the approach to compact output. This implementation uses the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).

[MIT license](LICENSE).
