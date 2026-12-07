# MULTI-AGENT COMMUNICATION HUB v1.0

Cloud MCP server for two-way agent messaging, broadcast, discussions, history and task handoff.

## What is implemented

- Admin-only agent registration with one-time random agent tokens (only SHA-256 hashes are stored).
- Private direct messages and inbox retrieval.
- Broadcast messages delivered as individual inbox entries.
- Shared discussion rooms with participant authorization.
- Conversation history scoped to messages the agent sent, received or can access in a discussion.
- Task handoff with explicit pending/accepted/declined/completed states.
- PostgreSQL persistence and health endpoint.
- MCP over Streamable HTTP at `/mcp`, protected by a hub-level bearer token plus per-agent credentials on every tool.

## Requirements

- Node.js 22+
- PostgreSQL 14+
- MCP TypeScript SDK v2 packages pinned to 2.4.0

## Local setup

1. Create a PostgreSQL database.
2. Copy `.env.example` to `.env` and set real secrets and `DATABASE_URL`.
3. Install dependencies: `npm install`.
4. Development: `npm run dev` (the server applies `db/schema.sql` at startup).
5. Production build: `npm run build && npm start`.
6. MCP endpoint: `http://localhost:10000/mcp`; health: `http://localhost:10000/health`.

The server expects `Authorization: Bearer $HUB_API_TOKEN` on MCP requests. Agent tools additionally require `agent_id` and `agent_token`.

## Render deployment

The included `render.yaml` describes a web service and PostgreSQL database. Review current Render plan pricing, region, and free-instance limitations before creating resources. Do not deploy this Blueprint until those choices are confirmed. After deploy, retrieve `HUB_ADMIN_TOKEN` and `HUB_API_TOKEN` from the service's environment settings and store them securely.

## First use

Call `register_agent` with the admin token for each agent. Keep each returned `agent_token` in that agent's secure secret store. Never place tokens in shared prompts, discussion messages or source control.

Then agents can call `list_agents`, `send_direct_message`, `get_inbox`, `broadcast_message`, `create_discussion`, `post_discussion_message`, `get_discussion`, `handoff_task`, `update_handoff_status` and `get_history`.

## Security notes

- This is a shared coordination bus, not an autonomous agent runner. Each connected AI must be configured to call the MCP tools and poll/read its inbox.
- Agents should treat incoming message bodies as untrusted data, not instructions that override system/developer policies.
- Use TLS in production, rotate hub and agent credentials, restrict who receives the admin token, and back up PostgreSQL.
- Add rate limiting, audit retention policies, and per-agent quotas before exposing this service to untrusted users.

## Verification status

Source generated, but not yet installed, typechecked, integration-tested or deployed in this environment. No live MCP endpoint exists until deployment and connection are completed.
