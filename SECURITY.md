# Security

## Report a vulnerability

Please report security problems privately, through GitHub's private vulnerability reporting on this repository: open the **Security** tab and choose **Report a vulnerability**. If that option is not offered, open an ordinary issue that says only that you have a security report and asks for a private channel; keep the details out of it.

Include the version, your operating system, what you did, and what happened. This is a small project with no fixed response time. Once the report has been looked at, you will hear back whether it is confirmed and how a fix will ship. The current preview release is the only supported version; fixes land in the next release rather than as patches to older ones.

## What is in scope

Starlock Hub itself:

- the hub's listener and its routes: the MCP endpoint, the health check, the sign-in routes and the approval page;
- the approval page's checks on who may submit it, and its escaping of what servers send;
- OAuth sign-in, token storage and encryption;
- the checks on where output files may be written;
- the redaction of secrets in logs;
- how the config and the `.env` beside it are read, and what local programs receive from them;
- the Windows job-object helper.

Out of scope: vulnerabilities in the MCP servers you connect or the clients you use, which belong with their authors; anything that requires running code as the same user on the same machine, which the hub does not defend against (see below); and issues in dependencies, which are best reported to them, though a note here is welcome.

## Trust model

Starlock Hub is for one person on one machine, and its design assumes that everything running as that person is that person.

**Reach.** The hub listens only on the loopback interface and refuses requests whose `Host` or `Origin` header does not name it. Nothing on the network can reach it. Any program on the machine can, and a call it makes runs with the permissions of the account you signed in to the backend with. Treat the hub as you would your own shell.

**Permission.** Your client asks you once for permission to use `call_tool`. That one permission covers every backend tool behind the hub, because the client sees one tool where the hub sees many. The hub labels tools as reads or writes, reuses and retries only reads, and never retries a write, but it does not ask you again per tool.

**Approvals.** When a server asks a person to approve an action, the hub makes sure the answer comes from a person, in the client's dialog or on the hub's approval page, and acts on a client's answer only when it is an acceptance. The page accepts submissions only from itself: same origin, same site, and a single-use token, with every server-supplied string escaped and a strict Content-Security-Policy. It cannot tell your browser from another local program, which can read the page and submit it. The page protects against mistakes and other websites, not against software that already runs as you.

**Data.** OAuth tokens and client registrations are encrypted with AES-256-GCM, with a key the hub generates into its data folder or takes from `STARLOCK_ENCRYPTION_KEY`. Saved results and output files are not encrypted. The data folder and its files are created readable by you alone on Linux and macOS; on Windows, place it where only you can read it. Logs redact configured secrets, bearer tokens and OAuth codes, mask email addresses, and never record call arguments.

**Backends.** Remote servers must be reached over HTTPS, or plain HTTP on the loopback address; the hub does not follow redirects or speak to another origin than the one configured. Local programs receive a minimal environment plus what you configure, never the hub's encryption key, and run in a process group or Windows job object that ends with the hub. A write whose outcome is unknown is reported as possibly applied, and that server's reads are not reused until the window has passed.

**Output.** Files are written only under the allowed roots, the hub's own output folder by default, and an existing file outside that folder is never replaced.

The [approvals guide](docs/approvals.md) and [Using Starlock Hub](docs/usage.md) describe these behaviours in use.
