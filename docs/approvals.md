# Approvals

Some MCP servers ask a person to approve an action before they run it: sending a message, changing a shared record, sometimes even reading private data. Instead of running the tool, such a server answers with a question, a small form for the person to fill in. Starlock Hub gets that form to you, sends the server your answer, and gives the agent the result. The model never answers for you.

This is the way of asking defined by MCP 2026-07-28, the "input required" exchange, and it is the one the hub supports. A server that asks the older way, by sending the client a request of its own in the middle of the call, is not supported yet: no form or page appears, and the call fails with the server's own error.

This page explains how the question reaches you, what each answer does, how the agent gets the outcome, and what the hub's approval page protects against and what it does not.

## How the question reaches you

There are two ways, and the hub chooses by what your client can do.

**In your client's own dialog.** A client that can show forms, such as Claude Code, told the hub so when it connected. During the call, the hub forwards the server's form to it with the server's name in front of the message: `tracker asks: Allow post_comment on issue 41?`. You answer in the client, the hub sends the answer to the server, and the agent receives the tool's real result in the same call. If the server asks a second question, that appears the same way.

The page stays usable while the dialog is open. If the call is finished there, the agent gets that outcome. If the page moved the call on to the server's next question meanwhile, an answer from the dialog to the earlier question is not used: the agent is given the current link and told that the server has asked a new question since the client showed the first one, with the question as it now stands.

**On the approval page.** If your client cannot show forms, or its dialog failed, or it disconnected, the agent receives an `approval_required` error instead of a result:

```
tracker needs your approval before tracker__post_comment runs: Allow post_comment on issue 41?
approval_id:  2f1c…   approval_url: http://127.0.0.1:57384/approve/2f1c…
```

The agent is told to ask you to open the link and answer there, and then to fetch the outcome with the `approval_id`. It must not call the tool again. Open the link in a browser on the same machine as the hub.

A request that sends you to a website, rather than asking you to fill in a form, is always handled on the page, whatever your client can do.

## The approval page

The page shows which server is asking, the name of the tool, the server's message, the form fields the server sent, and, under **Exactly what will be sent**, the arguments the server will receive if you approve. Nothing on it has been interpreted or shortened by the hub; it is the server's question and the agent's arguments as they stand.

Three buttons answer it:

| Button | What happens |
|---|---|
| **Submit** | Your answers are checked against the server's form and sent to the server, which runs the call. For a request that continues on a website, the button reads **Continue**. |
| **Decline** | The server is told you declined, and the call does not go ahead. |
| **Cancel** | The server is told you dismissed the question, and the call does not go ahead. |

Decline and Cancel both reach the server, because on this page the answer is yours. Which one you choose only changes the word the server receives.

If a required field is empty, or a value is not among the server's choices, the page says so and asks again; nothing is sent. Once sent, the page shows one of five outcomes: **Done**, with the entry ID under which the result was saved; **Declined**; **Failed**, with the server's error and, for a write whose outcome is uncertain, a warning that it may already have taken effect; **Running**, if the call is still in progress when you refresh; or **No longer applies**, when the server's configuration or sign-in changed before your answer could be sent.

A server may ask more than once for one call, a second confirmation for example. The same page then shows the next form, and the agent keeps waiting on the same `approval_id`.

If the call asked for an output file, the page says so before you answer: "If the call succeeds, Starlock also writes its result to PATH." Once the approved call completes, the file is written with the same rules as for an ordinary call, the destination checked again at that moment, and the page and the agent's result both name it. If the file cannot be written, the approval ends as failed with "Could not write output file" and the entry number, and the stored result remains fetchable.

## Why a decline from a client is not passed on

When the form is shown in a client, the hub acts only on an acceptance. If the client answers "decline" or "cancel", the hub does not pass that to the server and leaves the approval open, with its page still available.

The reason is that some clients answer forms by themselves, instantly, without showing them to anyone. Codex does so under its `never` approval policy. From the hub's side, an automatic refusal and your considered one look identical, and treating the first as your decision would quietly refuse actions you never saw. So the agent is told what happened, naming the client and its answer:

```
Codex 0.174.0 answered "decline" when shown the approval for tracker__post_comment, so nothing ran
and tracker was not told. If the user saw the prompt and chose that, stop here. If they saw no
prompt, their client answered on its own; they can approve at approval_url instead.
```

If you did see the prompt and declined, nothing more happens, and the approval expires on its own. If you saw nothing, open the link and answer there. [Connect your clients](clients.md) explains how to let Codex show the forms instead.

## After you answer

An approval runs the call at most once. Submitting the page a second time is refused, and the page shows the outcome it already has.

The result of an approved call is saved in the archive under a new entry, which the page and the agent's result both name. It is never reused to answer a later read, because it answered one approved call; a read that needs approval asks again next time.

The agent gets the outcome with `hub_fetch`, giving the `approval_id`; from the terminal, `starlock fetch --approval ID`.

| Outcome | What `hub_fetch` returns |
|---|---|
| Not yet answered | `approval_pending`, with the link again, so the agent can remind you. |
| Still running | `approval_pending`, saying the approved call is running, with the hint to fetch again in a moment and not to call the tool again. |
| Done | The saved result, with its `entry_id`, in the view asked for, and the `file` details if the call asked for an output file. |
| Declined on the page | `approval_declined`, with what the server replied. |
| Failed after approval | The server's error, with `write_may_have_applied` when the hub cannot tell whether a write happened, and the `entry_id` of the stored result when there is one. |
| No longer applies | `approval_stale`: the server's configuration or sign-in changed after it asked, no answer was sent, and the call did not run. The agent can call the tool again. |
| Expired or unknown | `not_found`. A finished approval's result is still in the archive; `hub_search` finds it. |

The usual rules for writes apply: an approved write that times out is reported as possibly applied, and the server's reads are not reused for a while, so your check sees the live state.

## Pending approvals and expiry

`starlock approvals` lists every approval waiting for you, with the server, the tool, the link and when it expires. `hub_status` reports the same under `data.approvals.pending`, so an agent can find a link it lost.

An approval waits for your answer for `hub.approvals.timeout_s`, ten minutes by default. The same limit bounds how long a client's dialog may stay open. After it, the page says the approval has expired, and the agent gets `not_found`; it can start the call again. The deadline is only for answering: once you have answered, the approval keeps its ID while the approved call runs, however long that takes, and its outcome then stays fetchable for the longer of that limit and one hour.

Pending approvals are kept in memory. When the hub restarts, they are gone, and a call that needed one has to be made again.

## When the server's configuration or sign-in changes

An approval belongs to the server's configuration and sign-in as they were when it asked. If either changes before your answer is sent, through a reload that changed anything in that server's entry, even a label or a timeout, or through a new sign-in to it, the approval ends and nothing is sent: the page says it no longer applies, and the agent gets `approval_stale` with the advice to call the tool again. If the server still needs approval, you are asked again. A reconnect, a token refresh, or a reload that changed nothing leaves the approval valid.

## What is logged

Each approval leaves a line in the hub's log when it is requested, with its ID, the server and the tool, and another when it is answered: whether through the page or a client, which client by the name it gave, such as `Claude Code 2.1.354` or `Codex 0.174.0`, what was answered, and the resulting state. A client that answered without approving is logged as such, as is an answer from a client that was not used because the server had asked a new question, and an approval that no longer applies because the server's configuration or sign-in changed. The arguments are never logged.

The log is printed to the terminal while the hub runs there, and always written to `logs/hub.log` in the data folder; `starlock logs` prints it.

## What the page protects against, and what it does not

The page is meant to make sure that a person, and not a program, answers. Against other websites it does that well. Every string the server sent is escaped before it is shown. A submission is accepted only from the page itself: the browser's `Origin` must be the hub's own address, the browser must report the request as same-origin, and it must carry the single-use token the page was rendered with. The page sends a strict Content-Security-Policy, refuses to be framed by another page, and keeps the referrer to itself. A submission from another origin, without an origin, or with the wrong token is refused with 403; one in the wrong format with 415; an oversized one with 413; and a second submission with 409. A submission the page cannot use is answered with 400 and the current question shown again, with the reason above it: the server has asked a new question since that page was shown, so an answer to the earlier one is refused; the form is incomplete; or a required field is empty or a value is not among the server's choices. Each page records which question it showed, so a submission from an old page can never answer the next question.

What the page cannot do is tell your browser from another program on your machine. Any local process can fetch the page, read the token, and submit it. The page protects you against mistakes and against other websites, not against software that already runs as you. A program with that much access could also read the hub's data folder directly. This is the hub's trust model throughout: it is for one person on one machine, and anything running as that person is that person.

## Servers the hub cannot satisfy

A server may refuse a call because the client lacks a capability it requires. The hub reports that as an `upstream_error` naming the missing capability, and marks the call as not having run, so a write is not reported as possibly applied.

The hub can collect two kinds of answer for a server: a form you fill in, and a link you follow. A server asking for anything else is reported as asking for input the hub cannot collect, and the call does not run.

## How the hub talks to servers that ask

Asking a person before acting, by answering a call with a form and running the tool when the call is repeated with the answer, is part of MCP 2026-07-28, which also did away with the connection handshake: each request carries its protocol version, client name and capabilities. Earlier revisions let a server ask with a request of its own in the middle of a call instead. The hub does not offer backends that older form, so a server that asks that way is told the client does not support it, and the call fails with that error. Some servers also behave differently depending on how a client opens the connection, and may wrap an approval request inside an ordinary-looking result on an older-style connection.

So for a Streamable HTTP server the hub speaks 2026-07-28 first, when it lists the server's tools. If the server answers, the hub stays in that mode for every call. If the server refuses in the way an older server does, the hub switches to the classic handshake for that server and stays with it. It decides this once, at discovery, and never repeats a tool call to find out. Local programs and legacy SSE servers always use the classic handshake. If an older-style connection ever returns a wrapped approval request, the hub reports an `upstream_error` saying the requested data was not returned, marks the call as not having run, and never hands the server's private state to the agent.
