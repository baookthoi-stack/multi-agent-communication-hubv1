## Remaining integration work

1. Install dependencies and run typecheck/build.
2. Resolve any SDK API/type mismatches from the pinned MCP SDK v2.4.0.
3. Add integration tests for registration, permissions, inbox visibility, discussion membership, handoff transitions and pagination.
4. Deploy to the selected cloud host and create PostgreSQL only after plan/cost/region confirmation.
5. Put the verified deployed MCP endpoint and chosen authentication declaration in the final plugin package's `mcp.json`.
6. Create the private ChatGPT plugin only after the MCP endpoint is verified. Do not ship a fake endpoint or placeholder `mcp.json`.
