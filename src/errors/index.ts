import { HubError } from "../contracts/index.ts";
export function classify(e: unknown): HubError {
    if (e instanceof HubError)
        return e;
    const message = e instanceof Error ? e.message : "Unexpected failure", code = (e as {
        code?: number;
    } | null)?.code;
    if (code === 401)
        return Object.assign(new HubError("auth_required", "Backend requires sign-in"), { refused: true });
    // The SDK reports a malformed reply with the bad-arguments code, though the tool may well have run.
    if (code === -32602 && /invalid tools\/call result/i.test(message))
        return new HubError("upstream_error", "The backend's reply could not be used: " + message);
    if (code === -32602)
        return Object.assign(new HubError("invalid_arguments", message), { refused: true });
    // The backend needs a client ability the hub could not offer; the tool did not run.
    if (code === -32021)
        return Object.assign(new HubError("upstream_error", "The backend requires a client capability Starlock could not provide: " + message), { refused: true });
    if (code === -32601)
        return Object.assign(new HubError("upstream_error", message), { refused: true });
    if (code === -32001 || e instanceof Error && ["AbortError", "TimeoutError"].includes(e.name))
        return new HubError("timeout", "Backend did not answer before the deadline", { retryable: "yes" });
    if (code === -32000 && /^(?:MCP error -32000: )?Connection closed$/i.test(message) || typeof code !== "number" && /backend pipe is closed|fetch failed|ECONN|ENOENT|EPIPE|spawn/i.test(message))
        return new HubError("transport", "Connection to backend was lost", { retryable: "yes" });
    if (typeof code === "number")
        return new HubError("upstream_error", message);
    return new HubError("hub_error", "The hub could not complete the operation");
}
const signInTrouble = new RegExp([
    "^HTTP 403\\b", "\\bunauthori[sz]ed\\b", "\\b(?:not |un)authenticated\\b", "\\bnot (?:logged|signed) in\\b",
    "\\b(?:authentication|log[ -]?in|sign[ -]?in) (?:is )?(?:required|needed|failed)\\b",
    "\\b(?:session|credentials?|token|login|api[_ ]key) (?:has |have |is |are )?(?:expired|revoked)\\b",
    "\\binvalid[_ ](?:grant|credentials|api[_ ]key)\\b",
    "(?:^|\\b(?:status(?: code)?|HTTP|error|code)[ :=]*)401\\b", "\\bbad credentials\\b",
    "\\b(?:invalid|expired|revoked|missing)_(?:auth|token|credentials?|api_key|session)\\b", "\\b(?:token|session|auth)_(?:expired|revoked|invalid)\\b", "\\bnot_authed\\b",
    "\\b(?:token|api[_ ]key|credentials?|password)\\b[^.;]{0,40}? (?:is|are|was|were|has been|have been) (?:invalid|expired|revoked|incorrect)\\b",
    "\\bmust be (?:authenticated|logged in|signed in)\\b", "\\binvalid authentication\\b", "\\b(?:incorrect|wrong) (?:api[_ ]key|password|credentials?|access token)\\b"
].join("|"), "i");
// Failures a new token answers. A 403 is a permission the account lacks, which a refreshed login does not grant.
export function signInFailure({ detail }: HubError) {
    return detail.class === "auth_required" || detail.class === "upstream_error" && !/^HTTP 403\b/.test(detail.message) && signInTrouble.test(detail.message);
}
// Bad arguments or a missing record say nothing about the connection. Sign-in trouble does, even when
// the backend reports it as an ordinary tool error. Used for health reports only, never to change state.
export function needsAttention({ detail }: HubError) {
    return !["upstream_error", "invalid_arguments"].includes(detail.class) || signInTrouble.test(detail.message);
}
