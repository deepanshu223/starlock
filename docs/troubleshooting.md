# Troubleshooting

Start with the config you started the hub with, and `starlock status --config FILE`. Most problems show up there as a server state and a reason. The commands below use `starlock`; from a checkout, `node bin/starlock.js` works the same way.

| What you see | Where to start |
|---|---|
| A command says it got no usable reply from the hub | [Reach the hub](#reach-the-hub) |
| `serve` exits at once, with code 3 or 4 | [Reach the hub](#reach-the-hub) |
| After updating a checkout, the hub behaves as before | [Reach the hub](#reach-the-hub) |
| An agent sees eight tools, but none named after your server | [Find backend tools](#find-backend-tools) |
| A server is `disabled`, or `auth_required` | [Sign-in and credentials](#sign-in-and-credentials) |
| Sign-in with a provider fails or keeps coming back | [Sign-in and credentials](#sign-in-and-credentials) |
| One tool fails while its server is `ready` | [A failing tool](#a-failing-tool) |
| A local program exits during startup, or will not launch on Windows | [Local programs](#local-programs) |
| A remote server stays in `backoff` | [Remote servers](#remote-servers) |
| A write timed out or lost its connection | [Uncertain writes](#uncertain-writes) |
| A call was refused for an integer or an output file | [Refused calls](#refused-calls) |
| A call returned no entry ID, or an old ID is not found | [Saved results](#saved-results) |
| A summary or raw result is incomplete | [Reading a large result](#reading-a-large-result) |
| An approval link says it has expired | [Approvals](#approvals) |
| The agent reports a decline, but you saw no prompt | [Approvals](#approvals) |
| The approval page refuses your submission | [Approvals](#approvals) |
| The approval page says it no longer applies | [Approvals](#approvals) |
| You need the log, and the hub is not in a terminal | [Logs](#logs) |

## Reach the hub

Only `serve` starts a hub; every other command talks to one that is already running. `starlock check-config FILE` prints the port the config uses, and `http://127.0.0.1:PORT/health` answers while the hub is up. Pass the same `--config FILE` to the commands, or set `STARLOCK_CONFIG`, so they look at the right port. `starlock doctor --config FILE` then reports what needs attention.

`serve` exits with code 3 when its port is already in use: another hub, or an earlier one still stopping. Stop it, or set a different `hub.server.port`. The launcher exits with code 4 when Node.js is older than 26.

From a checkout, the launcher runs the compiled code in `dist/` when it exists. After pulling changes, run `npm ci` and `npm run build`, or the old build keeps running. `STARLOCK_DEV=1` runs the source directly instead.

## Find backend tools

An agent, and `starlock tools`, see eight hub tools and no tool named after any server. This is how the hub works: backend tools are reached through those eight. Find one with `starlock find QUERY`, which also takes a server's name or prefix and lists that server's tools, or browse them with `starlock tools PREFIX`, where the prefix is the server's name followed by two underscores. `starlock describe TOOL` shows its arguments, and `starlock call TOOL` runs it.

A tool listed as unavailable belongs to a server that is not ready. `starlock status` says why. A tool a server offers but the hub could not claim, because another server already owns that name, appears under `name_conflicts` for that server; give one of them a different prefix.

## Sign-in and credentials

`starlock status SERVER --verbose` shows the server's state and its reason. `disabled` with `missing_env: NAME` means a variable the config refers to is not set; check its spelling in the config and in the `.env` beside the config. `invalid_config` names an OAuth setting that could not be used. After correcting a variable or a credential, `starlock reload SERVER` applies it without restarting the hub.

`auth_required` means the server wants a sign-in. `starlock auth SERVER` tells you how: a link to open when the hub manages the sign-in, or the backend's own instruction when it does not. For hub-managed sign-in, open the link in a browser on the same machine and finish within ten minutes.

When a provider refuses the sign-in:

- **The provider does not register clients automatically.** The hub's log, or the provider's page, says that client registration is not supported or that the client is unknown. Create a client with the provider, following its documentation, give it the hub's callback address, `http://127.0.0.1:PORT/auth/callback` with your hub's port, and set `oauth.client_id` and `oauth.client_secret` as `$NAME` references to values in `.env`. Providers may also require particular scopes in `oauth.scopes`, an API to be enabled on your account, or a setting that marks the client for use by an AI agent. Those requirements are the provider's, and its documentation is the place to look.
- **The callback does not match.** The provider says the redirect address is wrong. Register exactly `http://127.0.0.1:PORT/auth/callback` with the port your hub listens on, and set `oauth.redirect_uri` to the same address only if the provider needs a particular spelling.
- **The sign-in took too long, or the hub restarted meanwhile.** The callback page says the sign-in is expired or unknown. Open the link from `starlock auth SERVER` again.
- **You are asked to sign in again every hour or so.** The provider gave the hub an access token without a refresh token, so the hub cannot renew it. `status SERVER --verbose` shows `auth_state: expired` when it runs out. Whether a refresh token is issued depends on the provider and on how the client was registered with it.

A token the provider later rejects is removed, and the server returns to `auth_required`. Changing the server's address, client ID or provider in the config also invalidates stored tokens; sign in again.

## A failing tool

A server can be ready and still refuse one tool. `starlock doctor` flags a tool after a sign-in error, an HTTP 403, a timeout or a connection failure until it next succeeds; an ordinary error such as a missing record is not flagged. `starlock status SERVER --verbose` lists the flagged tools under `failed_tools`. Read the call's `error.class`, `message` and `hint`. A 403 is a permission the account lacks, which signing in again does not grant.

## Local programs

When a program exits during startup, check its command, arguments and working folder, then read what it wrote: `starlock logs SERVER --config FILE` prints its standard error, with secrets redacted. The command works while the hub is stopped. If the program has never written anything, the command says so.

A program receives a small environment unless you add variables under `env` or set `inherit_env: true`. A program that needs `APPDATA` or another variable the hub does not pass will say so in its own way; pass it under `env`.

On Windows, local programs run under the packaged helper `bin/windows-job.exe`, which needs the .NET Framework 4.x that Windows ships with. If an application-control policy denies the helper, the server's `last_error` says it cannot start the Windows backend job; ask the administrator to allow it, or use a remote server instead. A script that npm installed as `name.cmd` needs the extension in `command`. If PowerShell blocks `npm` or `starlock`, use `npm.cmd` and `starlock.cmd`.

## Remote servers

`starlock status SERVER --verbose` shows `last_error` and `next_retry_at` for a server in `backoff`. Retries start a second apart and stretch to fifteen minutes; `starlock reconnect SERVER` tries at once.

The address must be HTTPS, or HTTP on the loopback address, and must be the final address of the MCP endpoint: the hub does not follow redirects, so a server that redirects `/mcp` to `/mcp/` needs `/mcp/` in the config. The hub tries the newer, sessionless form of MCP first and switches to the classic handshake on its own when a server answers the way older servers do. A server that answers with an error the hub does not recognise as that is kept in `backoff`, with the error in `last_error`, so you can see what it said. A legacy server that only speaks SSE needs `"transport": "sse"`.

## Uncertain writes

If a result says `write_may_have_applied`, the request reached the server and the hub could not tell whether the action happened: the connection dropped, the call timed out, or the tool reported an error after it may already have saved. Check the service before trying again. The hub stops reusing archived reads from that server for a while, so your check sees the live state. The same applies to an approved write that fails after you approved it.

## Refused calls

An integer above 9007199254740991 cannot travel exactly as a JSON number, so the hub refuses a call carrying one and names the argument. Pass such an ID as a string.

Output files go under `hub.output.dir`, the `output/` folder in the data folder by default. To write elsewhere, list the folders in `hub.output.allowed_roots`, and include the output folder if you still want relative paths. An existing file outside the output folder is never replaced; choose a new name.

## Saved results

A small call without a scope is not saved, so it has no entry ID. Give the call a scope, ask for `--format summary`, or write it to a file, and it is kept.

An ID that is not found belonged to an entry that expired, after seven days by default, was evicted when the archive passed its size budget, or lives in a different data folder. Check that the commands and the hub use the same config, and `starlock search --scope NAME` to see which entries survive.

## Reading a large result

A summary is a view of a saved entry, not the whole of it. Fetch the entry with `--view raw` for the payload in pages, or `--view original` for the complete result as the server sent it. When a page has `next.offset`, pass that value back as `--offset`; `--max-bytes` asks for a bigger page. An entry saved by an older version of the hub holds only its payload, so `--view original` is not available for it. `--view snippet --query WORDS` shows the text around particular words without reading everything.

## Approvals

**The link says the approval has expired.** Approvals wait ten minutes by default, `hub.approvals.timeout_s`, and are forgotten when the hub restarts. Ask the agent to make the call again, and answer the new link. `starlock approvals` lists what is still waiting.

**The agent says you declined, but you saw no prompt.** Your client answered the form by itself, as Codex does under its `never` approval policy. The hub did not pass that answer on; the approval is still open, and the agent was given the page link. Open it and answer there, or let your client show forms: see [Connect your clients](clients.md).

**The page refuses your submission.** A 403 means the submission did not come from the page itself: a browser on another machine, a link opened inside another site, or a stale page whose token has changed because the server asked again. Open the link directly in a browser on the same machine and submit from there. A 400 shows the current question again with the reason above it: the server has asked a new question since the page you submitted was shown, the form was incomplete, or a required field was empty or held a value the server does not offer; answer the question as it now stands. A 409 means the approval was already answered, or no longer applies; the page shows the outcome.

**The page says the approval no longer applies.** The server's configuration changed through a reload, or someone signed in to it again, after the server asked. No answer was sent and nothing ran. Ask the agent to make the call again; if the server still wants approval, you are asked again.

**The agent keeps calling the tool instead of fetching the outcome.** Tell it to call `hub_fetch` with the `approval_id`. Each new call creates a new approval; the earlier one keeps waiting until it expires.

## Logs

The hub writes its log to `logs/hub.log` in the data folder, and prints it to the terminal as well when it runs in one. When it runs without a terminal, the file is the only copy; `starlock logs --config FILE` prints it, and works while the hub is stopped. Approval requests and answers appear there with the approval ID, the server, the tool, and who answered. Secrets, bearer tokens and OAuth codes are redacted, email addresses are masked, and the arguments of calls are never written.

## When the problem persists

[Report a problem](https://github.com/deepanshu223/starlock/issues) with your operating system, Node.js version, the backend's transport, the command you ran, and the `request_id` or `error.class` from the result. Use a small invented example that reproduces it. Keep credentials, account data, archived results and private logs out of public reports.

[Configuration](configuration.md) · [Using Starlock Hub](usage.md) · [README](../README.md)
