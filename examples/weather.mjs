// Resolve from the package rather than assuming npm placed the SDK beside this checkout.
const sdk = import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js");
await import(new URL("../examples/server/mcpServerOutputSchema.js", sdk));
