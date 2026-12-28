# Changelog

## Unreleased

The first preview, to be released as 0.1.0.

**One endpoint for every client.** The hub connects the MCP servers in one config file, local programs over stdio and remote servers over Streamable HTTP or legacy SSE, and serves them at a single loopback address. Clients see eight hub tools however many servers are connected, and reach backend tools by their prefixed names through `hub_find_tools`, which also finds a server's tools by the server's name and matches words such as GitHub in any letter case, `hub_describe_tool` and `call_tool`.

**Saved, shared results.** Results are archived in a local SQLite database with full-text search, which also reads results larger than the search index to the end, including in archives made with a smaller index. Large results return as a summary or outline with an entry ID that any client, or the terminal, can fetch later in the view it needs: summary, raw payload, the complete result as the server sent it, or a snippet. Reads are reused for a configurable window; writes are never reused or retried, and a write with an uncertain outcome is reported as possibly applied and stops reuse of that server's reads for a while.

**Approvals.** A server that asks a person to approve an action before running it gets that question to the person: in the client's own dialog when the client can show forms, otherwise on a page the hub serves locally, where the server, the tool, the exact arguments and the server's message are shown. Only an acceptance from a client is acted on; a decline made on the page is passed to the server. Each approval runs the call once, and the agent fetches the outcome by its approval ID; an output file the call asked for is written when the call completes. Pending approvals expire after a configurable time, which never cuts short a call that is already running, and are listed by `starlock approvals`. An approval ends if its server's configuration or sign-in changes before it is answered, and a dialog's answer is not used if the server has asked a new question since.

**Protocol support.** Streamable HTTP servers are addressed in MCP 2026-07-28 first, with a fall back to the classic handshake for older servers, decided once at discovery. The hub's own endpoint speaks MCP 2025-11-25 to clients.

**Sign-in.** Hub-managed OAuth for remote servers, with automatic client registration where the provider allows it and your own client ID and secret where it does not. Tokens are stored encrypted and refreshed before they expire.

**Terminal.** The `starlock` command uses the running hub's connections and archive: `tools`, `find`, `describe`, `call`, `search`, `fetch`, `approvals`, `status`, `doctor`, `auth`, `reconnect`, `reload` and `logs`, with `serve` and `check-config` for the hub itself.

**Platforms.** Windows and Linux, with Node.js 26 or later. Local programs run under a Windows job object or a POSIX process group so their whole process tree ends with the hub. macOS runs the full check in CI.
