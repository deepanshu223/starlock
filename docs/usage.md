# Using Starlock Hub

This guide covers everyday use: starting the hub, what an agent sees, the terminal commands, what a call returns, how results are saved and reused, sign-in, and keeping connections healthy. It assumes you have a config file. The [README](../README.md) walks through the bundled example, and [Configuration](configuration.md) explains every setting.

The commands below use `starlock`. From a checkout, `node bin/starlock.js` works the same way.

## Start the hub

```sh
starlock serve config.json
```

The hub runs in the foreground and prints its log to the terminal. With no path, it uses the file named by `STARLOCK_CONFIG`, then `~/.config/starlock/config.json`. Stop it with Ctrl+C: it finishes the requests in flight, tells each backend to stop, and waits for local programs to exit before it does.

While it runs, `http://127.0.0.1:PORT/health` answers with the hub's version and uptime. Whether each backend is ready is a separate question, answered by `starlock status`.

Everything the hub keeps lives in its data folder, `~/.starlock` unless you set `hub.data_dir`:

| Path | Contents |
|---|---|
| `archive.db` | Saved results, the search index, call statistics, and a few bookkeeping tables. |
| `tokens.db` | OAuth tokens and client registrations, encrypted. |
| `.key` | The encryption key, created on first use unless `STARLOCK_ENCRYPTION_KEY` is set. |
| `logs/hub.log` | The hub's log, as JSON lines, rotated at 10 MB. |
| `logs/servers/NAME.log` | What a local program wrote to its standard error, with secrets redacted. |
| `output/` | Files you ask the hub to write with `--output-file`. |

## What an agent sees

A client connects to `http://127.0.0.1:PORT/mcp` over Streamable HTTP and lists eight tools, however many servers you have connected:

| Hub tool | What it does |
|---|---|
| `hub_find_tools` | Finds backend tools by keyword, in their names and descriptions, or lists a server's tools by its name. |
| `hub_describe_tool` | Shows one backend tool's full input schema, required arguments, and whether it reads or writes. |
| `call_tool` | Runs one backend tool by its exact name. |
| `list_tools` | Lists the servers, or browses the tools whose names start with a prefix. |
| `hub_search` | Searches saved results, or lists recent ones. |
| `hub_fetch` | Reads a saved result by entry ID, the latest one for a tool, or the outcome of an approval. |
| `hub_status` | Reports the hub, each connection, pending approvals, and statistics. |
| `hub_reconnect` | Reconnects one server, or reloads its configuration first. |

The hub introduces itself to agents with one sentence: find backend tools with `hub_find_tools`, inspect their arguments with `hub_describe_tool`, then use `call_tool`. You can ask in plain words. "Find a tool on the hub that searches Microsoft's documentation and look up how to read a file in PowerShell" is enough for an agent to search, inspect and call.

A backend tool is named after its server: `learn__microsoft_docs_search` is the `microsoft_docs_search` tool of the server you named `learn`. The two underscores separate the server's name from the tool's own. If two servers offer a tool of the same name, each keeps its own prefixed name, so there is no clash unless you turn prefixes off; `hub_status` lists any name a server could not claim under `name_conflicts`.

A search can name a server as well as a tool. `find sample`, or `find sample__`, lists that server's tools, available ones first, in any letter case. Names match as whole words, so `samp` does not find `sample`. A word with inner capitals counts whole as well as in its parts, so `github`, `GitHub`, `git` and `hub` all find a tool described with GitHub. In a longer query, a server's name only breaks ties between tools that match the other words equally well; a server that happens to be called like a common word cannot push out tools that match on their own.

## From the terminal

Every hub tool is also a command, and the commands use the running hub's connections and archive, so what the terminal does and what an agent does are the same thing.

| Command | What it does |
|---|---|
| `tools [PREFIX]` | List the servers and their tool counts, or the tools whose names start with `PREFIX`. |
| `find QUERY` | Find backend tools by keyword, or by a server's name. `--server NAME` limits the search to one server. |
| `describe TOOL` | Show a backend tool's input schema and required arguments. |
| `call TOOL` | Run a backend tool. Arguments with `--arg KEY=VALUE`, `--args JSON`, or `--args-file FILE`. |
| `search [QUERY]` | Search saved results, or list recent ones. Filter with `--scope`, `--tool`, `--since-hours`. |
| `fetch [ENTRY_ID]` | Read a saved result. `--tool NAME` fetches that tool's latest entry; `--approval ID` the outcome of an approval. |
| `approvals` | List calls waiting for your approval, with the link to answer each one. |
| `status [SERVER]` | Show the hub and its connections. `--verbose` adds per-server detail and history. |
| `doctor` | Report the backends that need attention, in one line each. |
| `auth SERVER` | Show how to sign in to one backend. |
| `reconnect SERVER` | Reconnect one backend. |
| `reload SERVER` | Reread one backend's config and `.env`, then reconnect it. |
| `logs [SERVER]` | Print the hub log, or one local program's standard error. |

Each command needs to know which hub to talk to. Pass `--config FILE` to read the address from the config, set `STARLOCK_CONFIG` once, or pass `--url http://127.0.0.1:PORT/mcp` to skip the config altogether. Only `serve` starts a hub. `check-config` and `logs` read files and work without one; every other command talks to a hub that is running. Run `starlock COMMAND --help` for a command's options.

Commands print the hub's JSON reply, indented when you are at a terminal and compact when piped. The exit code is 0 on success, 1 when the operation or the connection failed, and 2 for a usage error. `serve` exits with 3 when its port is already in use, and the launcher exits with 4 when Node.js is older than 26.

Arguments to `call` arrive at the backend as JSON. `--arg city=Lisbon` sets a string; for a number, a boolean, a list or a nested object, pass the whole object with `--args '{"count": 5}'` or put it in a file and use `--args-file`, with `-` for standard input. The hub checks arguments against the tool's schema before sending them, so a missing required argument or a string where a number is expected comes back as `invalid_arguments` without reaching the server. An integer above 9007199254740991 cannot travel exactly as a JSON number, so the hub refuses it, naming the argument; pass such an ID as a string.

## What a call returns

A call returns one JSON object. `ok` says whether it succeeded, `op` and `request_id` identify the operation, and `tool` and `label` name what ran and whether it counts as a read or a write. The rest depends on the size of the result.

A small result comes back whole. `mode` is `raw`, `data` is the payload, and `data_format` says whether it is `json`, plain `text`, or, for results with several content blocks, the MCP content or result itself.

A large result is saved and comes back compact. For a list, `mode` is `summary` and `data` is a small table: a first line such as `[120 items, showing 1-25]{id,title,status}` followed by one comma-separated row per item, with the columns chosen by what is informative, up to twelve. For a single large record, `mode` is `outline`: the record's size, a tree of its top-level fields, and an excerpt. In both cases `summarized` is `true`, and the table or outline ends with the entry ID to fetch for the rest. `items` gives the total and how many are shown, and `next.offset` tells you where the next page starts.

`entry_id` appears whenever the result was saved. A result is saved when any of these holds:

- the call named a scope;
- the call asked for an output file;
- the call asked for `--format summary` or `--format original`;
- the result is larger than the saving threshold, 10 KB by default.

A small, unscoped call has nothing to fetch later. Give it a scope if you want it kept.

If the backend's own reply has a cursor for its next page, under a field such as `next_cursor` or `nextPageToken`, the hub reports it as `next.cursor` with `next.cursor_field`, so an agent can ask the backend for the next page without reading the whole response to find out how.

### Views when fetching

`fetch` reads a saved entry in the view you need:

| View | What you get |
|---|---|
| `auto` | A summary or outline when the entry is large, otherwise the payload. The default. |
| `summary` | The compact table or outline, always. |
| `raw` | The payload, paged. A page is 32 KB unless you pass `--max-bytes`, up to 1 MB. Pass `next.offset` back as `--offset` for the next page. |
| `original` | The complete result as the server sent it, including its ordered content blocks. Available for entries saved by this version of the hub; older entries hold only the payload. |
| `snippet` | Up to five windows of text around the words in `--query`, so an agent can check one fact in a large result without reading it all. |

A result that is a list pages by item, so each page holds whole items. A text result pages by bytes, cut only at character boundaries.

Fetching an entry never calls the backend. The same entry can be read from any client and from the terminal, as long as the hub is pointed at the same data folder.

### Scopes

A scope is a name you give to a piece of work: `--scope release-notes`, `--scope demo`. Everything called under a scope is saved, and `search --scope NAME` lists what was saved under it. A scope is letters, digits and the characters `. _ : -`, up to 128 characters, starting with a letter or digit. Scopes also keep reuse honest: a read is reused only for the same scope.

### Search

`search` with no query lists the most recent entries, twenty by default. With a query it ranks entries by relevance, using an index of the first 1 MB of each by default, which holds most results whole. If the ranked search finds nothing, the hub falls back to a plain substring scan; `--mode substring` asks for the scan directly.

A result larger than the index is still searched in full. When the ranked entries leave room under the limit, the hub also reads the larger results to the end and lists any matches after the ranked ones, marked `ranked: false`. Ranking also matches other forms of a word, such as `deploys` for `deploying`; this extra reading looks for your words as you typed them, accents and punctuation included. When the ranked entries already fill the limit, a warning tells you that larger results were not searched past their indexed part; raise `--limit`, up to 100, or narrow the search.

A scan stops after a few seconds or a few hundred megabytes and says so in a warning; narrow it with `--scope`, `--tool`, which accepts a glob such as `learn__*`, or `--since-hours`. Each hit shows the entry ID, the tool, the scope, when it was saved, its size, and the first 200 characters.

### Files

`call TOOL --output-file notes.json` writes the full payload to a file and returns a short preview with `entry_id` and the file's path. A relative path lands in the hub's output folder, `output/` inside the data folder unless you set `hub.output.dir`. Only that folder may be written by default; to allow others, list them in `hub.output.allowed_roots`, including the output folder itself if you still want relative paths. Inside the output folder a file can be replaced. Anywhere else, an existing file is never overwritten, so a connected agent cannot destroy your own files. With `--format original`, the file holds the complete result instead of the payload. A call that needs approval writes its file once the approved call completes, however the approval was answered; the approval page says where.

## Reuse and freshness

The archive is history, and it is also a source of answers. When a read is called again with the same arguments and the same scope within the reuse window, an hour by default, the hub answers from the saved entry instead of calling the server. The reply then carries `reused` with the entry's age and when it was saved. Two identical reads arriving at the same time share one call to the server.

Several things make the hub call the server anyway:

- `--fresh` on that call, or `fresh: true` from an agent.
- A write to the same server since the entry was saved. Any write starts a new generation for its server, and reads from before it are no longer reused, though they stay in the archive.
- A reconnect or reload of the server.
- A server that needs sign-in or is disabled. The hub does not answer for a server you cannot currently reach.
- A server with a login of its own, whether hub-managed OAuth or a login the backend manages. Its reads are not reused across a restart of the hub, because what the account can see may have changed meanwhile.

Set `hub.archive.reuse_max_age_min` to `0` to keep the history but always call the server.

A read that fails because the connection dropped or the server answered that it was unavailable is retried once, after a short pause, and the reply says so in a warning. A write is never retried.

## Writes

The hub decides whether a tool reads or writes from three sources, in this order: the tool names you list under `labels.write` and `labels.read` in the server's config, then the tool's own `readOnlyHint` annotation, and otherwise it treats the tool as a write. `describe` shows the label the hub settled on. Labelling matters, because only reads are reused and retried.

A write is sent once. If it fails after the request reached the server, the reply says `write_may_have_applied: true` with `retryable: "unknown"`, because the hub cannot know whether the action happened: a timeout may have landed, and a tool can save first and fail afterwards. Only a refusal that plainly came before the tool ran, such as a 401 or 403, rejected arguments, or an unknown method, is reported as not applied. After an uncertain write, the hub stops reusing that server's reads for one reuse window, and remembers this across restarts, so a check you make sees the live state and never a saved answer from before the write.

When you see `write_may_have_applied`, check the service before trying again.

## Sign-in

A backend can be open, can manage its own login, or can have the hub manage an OAuth sign-in for it. `starlock auth SERVER` tells you which, and what to do.

**Hub-managed sign-in.** For a remote server configured with `"oauth": {}`, `auth SERVER` prints a `sign_in_url`, `http://127.0.0.1:PORT/auth/SERVER`. Open it in a browser on the same machine. The hub sends you to the provider's sign-in page, the provider sends you back to `http://127.0.0.1:PORT/auth/callback`, and the tab says `Signed in to SERVER`. Finish within ten minutes, or start again. The hub stores the tokens encrypted and refreshes them before they expire when the provider gave it a refresh token. If the provider did not, you sign in again when the token expires; `status` then shows `auth_state: expired`.

Until you have signed in, calls to that server fail with `auth_required` and carry the sign-in URL, and `status` shows the server as `auth_required`. If the provider later rejects the hub's refresh token, the stored tokens are removed and the server returns to `auth_required`; sign in again.

The hub discovers the provider from the server itself, through the metadata the server points to when it refuses an unauthenticated request. It registers itself with the provider when the provider allows that, and otherwise uses the client ID and secret you configure. [Configuration](configuration.md#hub-managed-sign-in) covers both.

**A login the backend manages.** Some servers sign in on their own, through a browser they open or a token file they keep. Complete their process, then `reconnect SERVER`. You can set `auth_hint` in the server's config to the instruction you want `auth SERVER` to show.

**A token in a header.** For a server that takes a static token, put it in the `.env` file beside your config and reference it from the server's `headers`. After rotating it, `reload SERVER` picks up the new value without restarting the hub.

## Keep connections healthy

`starlock status` shows every server with its state, how many tools it offers, how many are available right now, and its sign-in state. `status SERVER --verbose` adds the last error, the time of the last success, how often the hub has restarted it, which tools have been failing, and call statistics for the last day and for all time.

| State | Meaning |
|---|---|
| `connecting` | The hub is starting the program or opening the connection. Calls wait up to ten seconds for it. |
| `ready` | Connected, tools listed, answering health checks. |
| `reconnecting` | The connection dropped and the hub is restoring it. |
| `backoff` | A connection attempt failed. `last_error` says why and `next_retry_at` when the hub tries again. Retries start a second apart and stretch to fifteen minutes. A local program is restarted at most twenty times an hour. |
| `auth_required` | The server needs a sign-in. `auth SERVER` tells you how. |
| `disabled` | You set `disabled: true`, or the config could not be used: a missing variable, an invalid OAuth block. `reason` says which. |

The hub checks each ready server every minute. A server that stops answering is reconnected, unless it is busy with your calls, in which case the hub waits until a call also times out before it decides the connection is gone.

A tool that fails because of sign-in, a 403, a timeout or a lost connection is flagged for that server until it succeeds again; ordinary errors such as a missing record are not. `doctor` reports every server that is not ready, has flagged tools, or has a sign-in problem, and exits with 1 if there is anything to look at.

`reconnect SERVER` drops the connection and makes a new one; calls in progress on that server fail. `reload SERVER` also rereads that server's section of the config and the `.env` beside it, so a changed header, variable or command takes effect without restarting the hub. Adding or removing a server, changing a server's prefix, or changing anything under `hub` needs a restart.

`starlock logs` prints the hub's log, and `starlock logs SERVER` what a local program wrote to its standard error. Both read the files in the data folder, so they work while the hub is stopped. Secrets you configured, bearer tokens and OAuth codes are redacted before they are written; email addresses are masked; and the arguments of calls are never logged. A local program that writes more than 120 lines a minute has the rest dropped, with a note of how many.

## When a server asks for approval

Some servers ask a person to confirm an action before running it. The hub passes the question to you, in your client or on a local page, and acts only on your answer. See [Approvals](approvals.md).
