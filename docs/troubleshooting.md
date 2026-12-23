# Troubleshooting

Use the config you started the hub with. The commands below use `starlock`; from a checkout you can always use `node bin/starlock.js` instead.

| Symptom | What to check |
|---|---|
| The CLI can’t connect | Run `starlock check-config config.json` to see the configured port, then `starlock doctor --config config.json`. Only `serve` starts a hub. For the sample, `http://127.0.0.1:57385/health` checks the listener; readiness of each backend appears in `status`. |
| An agent sees eight tools, but no tool named after the backend | This is expected. Use `find QUERY` or `tools PREFIX` to discover backend names. Inspect one with `describe TOOL`, then run it with `call TOOL`. A tool listed as unavailable may belong to a reconnecting server. |
| A server is disabled or needs sign-in | Run `status SERVER --verbose` and read the reason. Check variable names and the location of the adjacent `.env`. Run `auth SERVER` for sign-in instructions and `reload SERVER` after correcting its config or credentials. |
| One tool fails but the server is ready | Reachability and tool permissions are separate. `doctor` flags a tool after a sign-in, HTTP 403, timeout or connection failure, until that tool succeeds; ordinary errors such as a missing record are not flagged. Look at `status SERVER --verbose` for the flagged tool and inspect the call’s `error.class`, message and hint. A successful ping doesn’t grant permission. |
| A local program exits during startup | Check its executable, arguments and working directory. Read `logs SERVER --config config.json` for that program’s redacted stderr. `logs --config config.json` shows the hub log. Both can be read while the hub is stopped. |
| A write timed out or lost its connection | If the result says `write_may_have_applied`, check the upstream service before trying again. The backend may already have completed the write. The hub stops reusing archived reads from that server for a while, so your check sees the live state. |
| A call was refused because an integer is too large, or an output file was refused | Pass integers above 9007199254740991 as strings. Output files go under `hub.output.dir` unless `hub.output.allowed_roots` lists other folders, and an existing file outside the output folder is never replaced. |
| A call returned no entry ID, or an old ID no longer works | A small, unscoped call may have nothing to archive. Use a scope on the next call. For an existing ID, check that you selected the same data directory; entries can expire or be evicted. `search --scope NAME` lists surviving entries. |
| A summary or raw result is incomplete | Fetch the ID with `--view original` for the SDK result or `--view raw` for the payload. When a page has `next.offset`, pass that value back with `--offset`. An original cannot be reconstructed for an older entry that stored only its payload. |
| A Windows script or local helper won't launch | Use `npm.cmd` and the Node launcher if script policy blocks a PowerShell shortcut. Stdio requires the packaged Windows Job Object executable and .NET Framework 4.x. If application control denies that executable or nested jobs, use an allowed remote backend or ask the administrator to approve the helper. |

For a bug report, include the OS, Node version, transport, command, and the request ID or error class. Use a small invented example. Keep credentials, account data, archived results and private logs out of public reports.

[Configuration](configuration.md) · [Quick start](../README.md)
