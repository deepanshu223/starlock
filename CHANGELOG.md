# Changelog

## Unreleased

- Support stateless MCP tool approvals over Streamable HTTP, retain the handshake for older servers, and fix local approval forms rejected by browsers sending a null origin.
- Initial preview: one local MCP endpoint for configured stdio, Streamable HTTP, and legacy SSE backends. Agent clients discover and call backend tools through eight hub tools.
- CLI access to the same running connections and archive, including per-server sign-in instructions, reconnect, reload, and diagnostics.
- Searchable, scoped results with entry IDs, compact previews, and retrieval of the original result received by the SDK for newly stored entries.
