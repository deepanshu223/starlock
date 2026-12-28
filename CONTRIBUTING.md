# Contributing

A useful report describes the task you tried, the result you expected, and what the hub returned. Include the Node.js version, the operating system, and the backend's transport. A small invented backend or config that reproduces the problem is ideal. Keep real credentials and tool results private.

## Run the checks

From a source checkout with Node.js 26 or later:

```sh
npm ci
npm run check
```

The check typechecks the project, runs the isolated tests, and packs the project for installation into a temporary consumer. The package check runs the build, starts the installed hub and a local backend, and verifies a tool call and an archive fetch through the MCP SDK. The test servers need no account. On Windows, use `npm.cmd` if your shell blocks npm's PowerShell shim.

For a focused change, use `npm test`, `npm run typecheck`, or `npm run test:package`. The package check prefers cached dependencies and can contact npm on a cold cache. To repeat it without registry access once the cache is warm, run `npm --offline run test:package`.

Use `npm run build` after changing source when trying the compiled launcher, or set `STARLOCK_DEV=1` to try the source directly.

To see approvals for real, `test/fixtures/approval-backend.mjs` is a small stdio server that asks for approval the way such servers do. Point a scratch config at it, on its own port and data folder, and call `g__send_message` from the terminal or a client.

## Changes that affect users

- Exercise the public behaviour you changed. For routing or retry changes, check which backend received the call and how many times it ran. For archive changes, check what a separate client can retrieve by entry ID. For approval changes, check what ran, and when.
- Update the page that describes the behaviour: the [README](README.md) for what the hub is and the quick start, [Using Starlock Hub](docs/usage.md) for commands and results, [Configuration](docs/configuration.md) for settings, [Connect your clients](docs/clients.md) and [Approvals](docs/approvals.md) for those, and [Troubleshooting](docs/troubleshooting.md) for a symptom. Add a line under **Unreleased** in the [changelog](CHANGELOG.md).
- Write documentation for the person using the hub, in the second person, with invented examples. Say what was verified and on what.
- For Windows stdio helper changes, rebuild `bin/windows-job.exe` with `scripts/build-windows-job.cmd` and test it through the packaged launcher. The helper's [C# source](bin/WindowsJob.cs) ships alongside it.

Pull requests run the release check on Windows, Linux and macOS. These checks do not publish packages.
