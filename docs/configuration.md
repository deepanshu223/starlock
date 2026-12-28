# Connect your MCP servers

Use one JSON file for the hub and its backends. The file path after `serve` or `check-config` selects it. With no path, the hub uses `STARLOCK_CONFIG`, then `~/.config/starlock/config.json`.

## Set up a backend

Start with the [working local example](../examples/local.json) or the [public remote example](../examples/public-mcps.json). The server name becomes its tool prefix: a server named `learn` exposes names beginning with `learn__`.

This config connects Microsoft Learn over HTTP. To add a local server as well, replace `./my-server.mjs` with the path to your own MCP program:

```json
{
  "hub": {
    "server": { "host": "127.0.0.1", "port": 57385 },
    "data_dir": "./hub-data"
  },
  "servers": {
    "learn": {
      "url": "https://learn.microsoft.com/api/mcp",
      "transport": "streamable-http"
    },
    "notes": {
      "command": "node",
      "args": ["./my-server.mjs"],
      "env": { "NOTES_TOKEN": "$NOTES_TOKEN" }
    }
  }
}
```

Use `command` and `args` for stdio, or `url` and `transport` for a remote server. For older remote servers, `transport: "sse"` is also supported. A remote URL must use HTTPS unless it is on loopback. Relative config paths such as `data_dir` and `cwd` resolve against the config file’s directory. A stdio server starts in that directory unless you set `cwd`.

Keep `hub.data_dir` outside a shared folder or source checkout when working with real accounts. When running two hubs on the same machine, give them different ports **and** data directories. The examples use the same port; run one at a time.

## Credentials

- **Local program:** Put `NOTES_TOKEN=your-value` in a private `.env` beside your config for the example above. A missing reference disables the affected server. Children get the platform’s base environment and explicitly configured variables; `inherit_env: true` opts into wider inheritance.
- **Remote server with a static header:** Set a header value to a complete variable reference, for example `"headers": { "Authorization": "$SERVICE_AUTH" }`. Set `SERVICE_AUTH` to the complete header value, including `Bearer ` if the service requires it. The hub expands a whole `$NAME` value, not variables embedded in other text. A value in the adjacent `.env` takes precedence over the shell’s value.
- **Remote server with hub-managed OAuth:** Add `"oauth": {}` instead of an Authorization header. Start the hub, run `auth SERVER`, and open the sign-in URL. When the provider requires a registered client, set `oauth.client_id` and, if needed, `oauth.client_secret` using variable references. The callback is on the hub’s own port at `/auth/callback`.
- **Backend manages its own login:** Complete its own sign-in flow. You can set `auth_hint` to the instruction you want the hub to show when sign-in is needed.

## Tool approvals

Even reads may require approval. For `streamable-http`, Starlock first lists tools using [MCP 2026-07-28 request metadata](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http#backward-compatibility). If discovery indicates an older server, Starlock uses the SDK's initialization handshake instead. It never repeats a tool call to choose a protocol.

Answer in the client. If the client can't show the form or times out, check `hub_status` under `data.approvals.pending` for the matching request. Open its `approval_url` in a local browser and review the tool and arguments before answering. Use `hub_fetch` with its `approval_id` to retrieve the result without running the tool again. Don't resubmit declined requests. Pending approvals expire on restart or after `hub.approvals.timeout_s` (default 600 seconds).

## Validate and use the config

From a checkout, run these with the path to your config:

```sh
node bin/starlock.js check-config config.json
node bin/starlock.js serve config.json
```

Use the same file for CLI operations in another terminal: `node bin/starlock.js status --config config.json`. You can set `STARLOCK_CONFIG` once instead, or point live commands at the listener with `--url http://127.0.0.1:57385/mcp`.

After editing an existing server or rotating its credentials, run `reload SERVER --config config.json`. Adding or removing a server, changing a server's `prefix`, changing the listener, or changing the hub’s data directory requires restarting the hub.

## Control what is stored and reused

A successful call is archived when it is scoped, requests a file, explicitly requests a summary or original, or exceeds the storage threshold. Use `--scope NAME` to group a run and `search --scope NAME` to find its entries. Use `--output-file PATH` for a disk copy: relative paths resolve under `hub.output.dir`, which defaults to the data directory’s `output/` folder. By default files can be written only there. To allow other folders, list them, and the output folder too if you still want relative paths, in `hub.output.allowed_roots`. Files in the output folder may be replaced. An existing file anywhere else is never replaced, so a connected agent cannot overwrite your own files.

The archive is both history and a source of reusable reads. To keep the history but always fetch live data, set `hub.archive.reuse_max_age_min` to `0`, or pass `--fresh` for one call. The default read-reuse window is 60 minutes. A dispatched write or connection-context change invalidates affected reads without erasing their history. When a write's outcome is uncertain (its result says `write_may_have_applied`), reads from that server are not reused for one reuse window, so a check never replays an answer from before the write landed. This holds across restarts. A write whose tool reports an error is treated the same way, because a tool can save first and fail afterwards. Changes to `hub.*` settings, including this window, take effect when the hub restarts. Use `hub.archive.ttl_days` to control expiry and `hub.archive.max_size_mb` for the disk budget.

Tools without a read-only annotation are treated as writes unless you explicitly label them. For a backend you know, set `labels.read` to its **upstream** read tool names (for example `["get_weather"]`). Writes are never answered from the archive or automatically retried.

Arguments travel as JSON, where integers above 9007199254740991 cannot be represented exactly. The hub refuses a call carrying one, naming the argument, before it reaches the backend; pass such IDs as strings.
