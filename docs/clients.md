# Connect your clients

Any MCP client that supports Streamable HTTP can use the hub. Give it the hub's address, `http://127.0.0.1:57384/mcp` with the default port, and no authentication. Start the hub before the client connects, and keep it running while you work.

Every client then sees the same eight hub tools and the same hint from the hub: find backend tools with `hub_find_tools`, inspect their arguments with `hub_describe_tool`, then use `call_tool`. All clients share the hub's connections and sign-ins, and everything one of them saves, another can fetch by its entry ID.

The two clients below were tried with the hub. The versions named are the ones that were used; their own documentation is the reference for their commands and settings.

## Claude Code

Add the hub for the current project:

```sh
claude mcp add --transport http starlock http://127.0.0.1:57384/mcp
```

Add `--scope user` to have it in every project, or `--scope project` to record it in the project's `.mcp.json` for everyone who works in that repository:

```json
{
  "mcpServers": {
    "starlock": {
      "type": "http",
      "url": "http://127.0.0.1:57384/mcp"
    }
  }
}
```

`claude mcp list` shows whether Claude Code can reach the hub, `claude mcp get starlock` shows the entry, `claude mcp remove starlock` removes it, and `/mcp` inside a session shows the connection and the tools.

**Permission.** Claude Code asks before using a tool from an MCP server, as it does for any server. The hub's tools appear under the name you gave the server, for example `mcp__starlock__call_tool`. Once you allow `call_tool`, that allowance covers every backend tool behind the hub, because Claude Code sees one tool where the hub sees many. Allow it with that in mind.

**Approvals.** Claude Code can show forms, so when a backend asks for your approval during a call, the question appears in Claude Code's own dialog, with the server's name in front of its message: `tracker asks: Allow post_comment on issue 41?`. You may see two prompts in one call: first Claude Code's permission prompt for `call_tool`, which is Claude Code's own and unrelated to the backend, then the backend's form. Answer the form, and the agent receives the real result in the same call. This was tried with Claude Code 2.1.354: both prompts appeared, and the action ran once.

Claude Code connects to HTTP servers with MCP 2026-07-28 first and falls back to the older handshake for servers that speak 2025-11-25, which is what the hub's endpoint speaks. The fallback is automatic.

## Codex

Add the hub:

```sh
codex mcp add starlock --url http://127.0.0.1:57384/mcp
```

Or write it into `~/.codex/config.toml` yourself:

```toml
[mcp_servers.starlock]
url = "http://127.0.0.1:57384/mcp"
```

`codex mcp list` shows the configured servers, and `/mcp` inside Codex shows the active ones.

**Approvals.** Codex decides by its own `approval_policy` whether an MCP server's form ever reaches you. Its configuration reference says of the granular setting `mcp_elicitations`: "When `true`, MCP elicitation prompts are allowed to surface instead of being auto-rejected." Under `approval_policy = "never"`, every form is rejected at once, without being shown to anyone. The hub notices that a client answered without approving and gives the agent the link to the approval page instead, so approvals still work, through the page. The agent is told exactly that: the client answered on its own, and you can approve at the link.

To keep Codex otherwise unattended while letting forms through to you, use the granular form of the policy:

```toml
approval_policy = { granular = { sandbox_approval = false, rules = false, skill_approval = false, request_permissions = false, mcp_elicitations = true } }
```

With this, the form appeared inside Codex, and the action ran once after it was accepted. This was tried with Codex 0.174.0. The setting is Codex's; check its current [configuration reference](https://developers.openai.com/codex/config-reference) before relying on the exact keys.

## Other clients

The rule is the same for every client. A client that declares MCP form elicitation when it connects receives a backend's approval form in its own dialog, with the server's name in front of the message. Any other client, and any client whose dialog fails, receives the page link from the hub and answers there. A request that would send you to a website is always handled on the page. Other clients have not been tried; if yours behaves differently, [say so](https://github.com/deepanshu223/starlock/issues).

The hub recognises a form-capable client by the capabilities it declared when it connected, and remembers that connection for 30 days, so a restart of the hub does not turn its dialogs into page links.

## Several clients at once

Connect as many clients as you like to the same hub. They share its connections and sign-ins, so a server you signed in to from one client is signed in for all of them. They share the archive, so an entry ID one agent reports can be fetched by another, or by you from the terminal. And they share the approvals: a question waiting for you is listed by `starlock approvals` and by `hub_status` whichever client raised it.

The [approvals guide](approvals.md) explains what you will see and what each answer does.
