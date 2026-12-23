# Contributing

A useful report describes the task you tried, the result you expected, and what the hub returned. Include the Node version, operating system, and backend transport. A small invented backend or config that reproduces the problem is ideal. Keep real credentials and tool results private.

## Run the checks

From a source checkout with Node.js 26 or later:

```sh
npm ci
npm run check
```

The public check typechecks the project, runs the isolated tests, and packs the project for installation into a temporary consumer. The package check runs the build, starts the installed hub and a local backend, and verifies a tool call and archive fetch through the MCP SDK. The test servers do not require an account. On Windows, use `npm.cmd` if your shell blocks npm’s PowerShell shim.

For a focused change, use `npm test`, `npm run typecheck`, or `npm run test:package`. The package check prefers cached dependencies and can contact npm on a cold cache. To repeat it without registry access after the cache is warm, run `npm --offline run test:package`.

Use `npm run build` after changing source when trying the compiled launcher, or set `STARLOCK_DEV=1` to try the source directly.

## Changes that affect users

- Exercise the public behavior you changed. For routing or retry changes, check which backend received the call and how many times it ran. For archive changes, check what a separate client can retrieve by entry ID.
- Update the README or the relevant [user guide](docs/configuration.md) when a command, config option, or result changes. Add a short entry under **Unreleased** in the [changelog](CHANGELOG.md).
- For Windows stdio helper changes, rebuild `bin/windows-job.exe` using [the build command](scripts/build-windows-job.cmd) and test it through the packaged launcher. The helper's [C# source](bin/WindowsJob.cs) ships alongside it.

Pull requests run the release check on Windows, Linux and macOS. These checks do not publish packages.
