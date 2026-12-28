# Configuration

One JSON file describes the hub and every server it connects. This page explains where the file lives, shows a complete example, and then lists every setting with its default.

## The file

`starlock serve config.json` and `starlock check-config config.json` take the path directly. The other commands take `--config FILE`. With no path, the hub looks at `STARLOCK_CONFIG`, then `~/.config/starlock/config.json`.

A few rules apply to the whole file:

- Relative paths inside it, such as `data_dir`, `cwd` and a local program's arguments, resolve against the folder the file is in. `~` means your home folder.
- A file named `.env` in the same folder supplies the values of variables the config refers to. It is read every time a server is loaded or reloaded.
- Unknown keys are errors. `check-config` reports them with their path, so a typo cannot pass silently.
- The file is UTF-8, with or without a byte-order mark.

## A complete example

```json
{
  "hub": {
    "server": { "host": "127.0.0.1", "port": 57384 },
    "data_dir": "~/.starlock",
    "archive": { "reuse_max_age_min": 60, "ttl_days": 7 },
    "approvals": { "timeout_s": 600 }
  },
  "servers": {
    "learn": {
      "url": "https://learn.microsoft.com/api/mcp",
      "transport": "streamable-http",
      "description": "Microsoft Learn documentation"
    },
    "notes": {
      "command": "node",
      "args": ["./notes-server.mjs"],
      "env": { "NOTES_TOKEN": "$NOTES_TOKEN" },
      "labels": { "read": ["list_*", "get_*"] }
    },
    "tracker": {
      "url": "https://tracker.example.com/mcp",
      "transport": "streamable-http",
      "oauth": { "scopes": ["issues.read", "issues.write"] }
    }
  }
}
```

With this `.env` beside it:

```
NOTES_TOKEN=the-token-the-notes-server-expects
```

`learn` is a public remote server. `notes` is a local program started by the hub, given one secret from `.env`, whose listing and reading tools are declared as reads. `tracker` is a remote server the hub signs you in to, asking for two scopes.

The bundled [local example](../examples/local.json) and [public example](../examples/public-mcps.json) are smaller starting points.

## Servers

Each key under `servers` names a server. The name is letters, digits and hyphens, up to 64 characters, starting and ending with a letter or digit; `callback` is reserved. The name becomes the prefix of the server's tools, so a server named `learn` exposes `learn__microsoft_docs_search`.

| Key | Meaning | Default |
|---|---|---|
| `command` | The program to start for a local server over stdio. Set exactly one of `command` and `url`. | |
| `args` | The program's arguments, as a list. | `[]` |
| `env` | Environment variables for the program. A value that is exactly `$NAME` is replaced by that variable. | `{}` |
| `inherit_env` | Give the program your whole environment, not just the basic variables. | `false` |
| `cwd` | The program's working folder. | The config file's folder |
| `url` | The address of a remote server. HTTPS, or plain HTTP on the loopback address. | |
| `transport` | `streamable-http`, or `sse` for an older remote server. Required with `url`. | |
| `headers` | HTTP headers sent on every request to a remote server. A value that is exactly `$NAME` is replaced. | `{}` |
| `oauth` | Let the hub manage sign-in. `{}` is enough for a provider that registers clients itself; see [Hub-managed sign-in](#hub-managed-sign-in). | |
| `auth_owner` | `hub` when the hub signs in (the default with `oauth`), `upstream` when the backend manages its own login. | |
| `auth_hint` | The instruction `starlock auth` shows for a backend that manages its own login. | |
| `disabled` | Keep the server in the config but do not connect it. | `false` |
| `description` | A note for yourself. | |
| `prefix` | `true` for `NAME__`, a string of up to 32 letters, digits, `_` and `-` to use instead, or `false` for no prefix. Two servers may not share a prefix. | `true` |
| `labels` | `read` and `write`: lists of the server's own tool names, with `*` wildcards, that the hub should treat as reads or writes. | `{}` |
| `shaping` | Hints for summarising this server's results; see [Shaping hints](#shaping-hints). | `{}` |
| `timeouts` | `connect_s`, `call_s`, `probe_s`: overrides of the hub-wide timeouts for this server. | The hub's values |

### Local programs

The hub starts a local server with `command` and `args`, in `cwd`, and talks to it over its standard input and output. What the program writes to standard error goes to `logs/servers/NAME.log` in the data folder, with secrets redacted.

The program receives a small environment: the path, your home folder, user, shell, language and time-zone variables, the temporary folder, and on Windows the system root, `ComSpec`, `PATHEXT`, `USERPROFILE`, `TEMP` and `TMP`. Add what it needs under `env`, or set `inherit_env: true` to pass your whole environment. The hub's own encryption key variable is never passed on.

On Windows, the hub runs each program under a small job-object helper, `bin/windows-job.exe`, so the program and every process it starts end together when the hub stops or restarts it. The helper needs the .NET Framework 4.x that Windows ships with. When `command` is `npm` or `npx`, the hub runs npm's own entry script through Node directly, so the arguments stay exactly as you wrote them; any other script that npm installed as `name.cmd` needs the extension in `command`. On Linux and macOS the program runs in its own process group, which the hub ends when it stops.

### Remote servers

A remote server has a `url` and a `transport`. The hub insists on HTTPS unless the address is on the loopback interface, never follows redirects, and refuses to speak to another origin than the one you configured. Give the final address of the MCP endpoint; if a server redirects `/mcp` to `/mcp/`, write `/mcp/`.

For `streamable-http`, the hub first speaks MCP 2026-07-28, which carries everything in each request. If the server turns out to be older, the hub switches to the classic handshake for that server and stays with it. It decides this once, when it lists the server's tools, and never repeats a tool call to find out. Legacy `sse` servers always use the classic handshake.

### Credentials

Secrets stay out of the config file. Put them in the `.env` beside it and refer to them:

| Where the secret goes | How to write it |
|---|---|
| A variable for a local program | `"env": { "NOTES_TOKEN": "$NOTES_TOKEN" }` |
| A header for a remote server | `"headers": { "Authorization": "$SERVICE_AUTH" }`, with the complete header value, including `Bearer `, in the variable |
| An OAuth client of your own | `"oauth": { "client_id": "$TRACKER_CLIENT_ID", "client_secret": "$TRACKER_CLIENT_SECRET" }` |

The replacement rule is simple and strict: a value that is exactly `$NAME` is replaced by the variable; a value with `$NAME` embedded in other text is left as it is. Only `env` values, `headers` values, `oauth.client_id` and `oauth.client_secret` are replaced. A value in `.env` wins over the same variable in the shell's environment.

If a variable is missing, that server is disabled rather than connected without its secret, and `status` shows `reason: missing_env: NAME`. Variables in `.env` that nothing refers to are reported as a warning when the hub starts, so a misspelt name is noticed.

### Hub-managed sign-in

For a remote server that uses OAuth, add `"oauth": {}` and the hub signs you in and keeps the tokens. The provider is discovered from the server itself. The hub registers itself with providers that allow it, with the client name `starlock`, and otherwise uses a client you create with the provider.

| Key | Meaning |
|---|---|
| `client_id`, `client_secret` | A client you registered with the provider yourself, usually as `$NAME` references. Set these when the provider does not register clients automatically, or when you prefer your own. |
| `scopes` | The scopes to ask for, as a list. Some providers require at least one. |
| `authorization_server` | The provider's address, when the server does not announce it. HTTPS, or loopback HTTP. |
| `redirect_uri` | The callback address, if the provider needs it spelled a particular way. It must be this hub's `http://127.0.0.1:PORT/auth/callback`. |

When you register a client with a provider yourself, give it the hub's callback address, `http://127.0.0.1:PORT/auth/callback` with your hub's port, and whatever else that provider asks of a client that acts for a person through an AI agent: particular scopes, a setting that marks the client for agent use, an API enabled on a project. That part belongs to your account with the provider and its documentation; the hub only needs the resulting ID and secret, and the scopes you want.

Tokens are stored in `tokens.db` in the data folder, encrypted with a key the hub generates into `.key` on first use. To hold the key yourself, set `STARLOCK_ENCRYPTION_KEY` to 32 bytes, as 64 hexadecimal characters or as base64; the variable's name can be changed with `hub.oauth.key_env`. Tokens are bound to the server's name, address, client ID and provider, so changing any of those means signing in again. The hub refreshes a token when 80% of its lifetime has passed, if the provider gave it a refresh token; otherwise you sign in again when it expires.

Set `auth_owner: "upstream"` for a backend that signs in on its own, and `auth_hint` to the instruction you want `starlock auth` to show for it.

### Reads and writes

The hub reuses and retries reads, and never writes, so it needs to know which is which. It looks first at `labels.write`, then at `labels.read`, then at the tool's own `readOnlyHint` annotation, and otherwise treats the tool as a write. Labels match the server's own tool names, not the prefixed ones, and `*` matches any run of characters:

```json
"labels": { "read": ["get_*", "list_*", "search"], "write": ["sync_*"] }
```

### Shaping hints

When a result is large, the hub summarises it: a list becomes a small table, a record becomes an outline. The hints tell it which fields matter for a server, or for particular tools. Set them under `shaping` in a server, under `hub.shaping.hints` for every server, or under a `tools` map in either, keyed by a tool-name pattern such as `search_*`.

| Hint | Meaning | Default |
|---|---|---|
| `priority_fields` | Fields to show first in a table, in order. | `id`, `key`, `number`, `title`, `name`, `summary`, `subject`, `status`, `state`, `updated*`, `created*` |
| `display_keys` | When a cell holds an object, the key whose value stands for it. | `displayName`, `name`, `login`, `title`, `key`, `value`, `text`, `emailAddress`, `id` |
| `noise_fields` | Fields left out of a table unless they are also priority fields. | `self`, `expand`, `_links`, `avatar*`, `node_id` |
| `exclude_fields` | Fields always left out. | none |
| `merge_objects` | Object fields whose children are lifted into the row. | `fields` |
| `cursor_fields` | Where the backend's cursor for its next page is found. | `next_cursor`, `nextCursor`, `cursor`, `nextPageToken`, `next_page_token`, `response_metadata.next_cursor` |

Each list adds to the defaults. To remove a default, prefix it with `!`: `"noise_fields": ["!self"]` shows `self` again. Patterns accept `*`.

## Hub settings

Everything under `hub` is optional. Changes here take effect when the hub restarts.

### Listener and data

| Key | Meaning | Default |
|---|---|---|
| `server.host` | `127.0.0.1`, `localhost` or `::1`. The hub listens only on the loopback interface. | `127.0.0.1` |
| `server.port` | The port, 1024 to 65535. The examples use 57385 so that they can run beside a hub on the default port. | `57384` |
| `data_dir` | Where the hub keeps its archive, tokens, logs and output. | `~/.starlock` |

### Connections (`lifecycle`)

| Key | Meaning | Default |
|---|---|---|
| `connect_timeout_s` | How long a server may take to connect and list its tools. | `30` |
| `call_timeout_s` | How long a tool call may take. | `120` |
| `probe_interval_s` | How often a ready server is checked. | `60` |
| `probe_timeout_s` | How long a check may take. | `10` |
| `backoff_initial_s` | The first wait after a failed connection. Each failure doubles it. | `1` |
| `backoff_max_s` | The longest wait between attempts. | `900` |
| `max_restarts_per_hour` | How often a local program may be restarted before the hub waits `backoff_max_s`. | `20` |
| `call_wait_ready_s` | How long a call waits for a server that is still connecting. | `10` |
| `shutdown_deadline_s` | How long the hub gives itself to stop cleanly. | `10` |
| `close_timeout_s` | How long each backend gets to stop before it is ended. | `5` |

### Results (`shaping`)

| Key | Meaning | Default |
|---|---|---|
| `threshold_kb` | A list larger than this is saved and summarised. | `10` |
| `single_record_max_kb` | A single record larger than this is saved and outlined. | `32` |
| `summary_max_kb` | The size of a summary or outline. | `6` |
| `raw_max_kb` | The largest payload returned whole from a call; larger ones are paged. | `128` |
| `page_kb` | The size of a page when fetching a saved result. | `32` |
| `fetch_max_kb` | The largest page `--max-bytes` may request. | `1024` |
| `max_columns` | The most columns in a summary table. | `12` |
| `hints` | Shaping hints for every server; see [Shaping hints](#shaping-hints). | |

### Archive (`archive`)

| Key | Meaning | Default |
|---|---|---|
| `ttl_days` | How long a saved result is kept. | `7` |
| `reuse_max_age_min` | How long a saved read may answer the same call again. `0` turns reuse off and keeps the history. | `60` |
| `max_size_mb` | The disk budget. When it is exceeded, the oldest entries are removed first. | `1024` |
| `index_max_kb` | How much of each new entry is indexed for ranked search, from `4` to `16384` (16 MB). Larger results are still searched in full, and matches past the index are listed after the ranked ones. A larger index uses more of the disk budget. | `1024` |
| `sweep_interval_min` | How often expired entries are removed. | `60` |
| `optimize_interval_h` | How often the database is compacted. | `24` |

### Output files (`output`)

| Key | Meaning | Default |
|---|---|---|
| `dir` | Where relative output paths land. | `output/` in the data folder |
| `allowed_roots` | Folders in which output files may be written. List the output folder too if you still want relative paths. | The output folder |

### Sign-in (`oauth`)

| Key | Meaning | Default |
|---|---|---|
| `client_name` | The name the hub registers with providers that allow it. | `starlock` |
| `refresh_fraction` | The share of a token's lifetime after which it is refreshed. | `0.8` |
| `key_env` | The variable that holds the encryption key, if you set one. | `STARLOCK_ENCRYPTION_KEY` |
| `login_timeout_s` | How long a sign-in may take once you open the link. | `600` |

### Approvals, discovery, search and logging

| Key | Meaning | Default |
|---|---|---|
| `approvals.timeout_s` | How long an approval waits for your answer, in a client dialog or on the page, before it expires. | `600` |
| `discovery.find_limit` | How many tools `find` returns. | `10` |
| `search.default_limit` | How many results `search` returns. | `20` |
| `logging.level` | `debug`, `info`, `warn` or `error`. | `info` |
| `logging.max_file_mb`, `logging.max_files` | Log rotation: the size of each file and how many are kept. | `10`, `5` |
| `logging.mask_emails` | Mask email addresses in the log. | `true` |
| `logging.child_lines_per_min` | How many lines a minute of a local program's standard error are kept. | `120` |

Two checks apply across settings: `backoff_initial_s` may not exceed `backoff_max_s`, and `threshold_kb` may not exceed `single_record_max_kb` or `raw_max_kb`, nor `page_kb` exceed `fetch_max_kb`.

## Apply a change

`starlock reload SERVER` rereads that server's section and the `.env` beside the config, then reconnects it. Use it after changing a server's command, arguments, headers, variables or labels, or after rotating a credential. It also starts a new generation for that server, so earlier reads are not reused.

Adding or removing a server, changing a server's prefix, or changing anything under `hub` needs a restart, because tool names across all servers are settled when the hub starts.

## Run two hubs

Two hubs on one machine need different ports and different data folders. Sharing a data folder is not detected. The bundled examples both use port 57385 and separate data folders; run one at a time.

## Validate

```sh
starlock check-config config.json
```

This prints the config file's path, the data folder, the port, and each server with its kind and whether it is disabled, with the reason. It does not start anything. Warnings about unused `.env` variables and invalid OAuth blocks appear here and when the hub starts.
