import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createMcpExpressApp } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { Pool, type PoolClient } from 'pg';
import * as z from 'zod/v4';
import type { Request, Response, NextFunction } from 'express';

const required = (key: string): string => {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required environment variable: ${key}`);
  return value;
};

const pool = new Pool({ connectionString: required('DATABASE_URL'), ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false } });
const adminToken = required('HUB_ADMIN_TOKEN');
const hubApiToken = required('HUB_API_TOKEN');
const host = process.env.HOST ?? '0.0.0.0';
const port = Number(process.env.PORT ?? 10000);
const allowedHosts = (process.env.ALLOWED_HOSTS ?? '').split(',').map(s => s.trim()).filter(Boolean);

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const safeEqual = (a: string, b: string) => {
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
};
const textResult = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
const fail = (message: string) => ({ isError: true, content: [{ type: 'text' as const, text: message }] });

async function authenticateAgent(agentId: string, agentToken: string, db: Pool | PoolClient = pool) {
  const result = await db.query('SELECT id, display_name, role FROM agents WHERE id = $1 AND token_hash = $2', [agentId, sha256(agentToken)]);
  if (!result.rowCount) throw new Error('Agent authentication failed. Check agent_id and agent_token.');
  await db.query('UPDATE agents SET last_seen_at = now() WHERE id = $1', [agentId]);
  return result.rows[0] as { id: string; display_name: string; role: string };
}

/**
 * Run a group of database operations atomically using one checked-out client.
 * Authentication and all transaction queries use that same client, avoiding
 * pool deadlocks caused by holding one connection while requesting another.
 */
async function withTransaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let releaseError: Error | boolean | undefined;
  let transactionStarted = false;

  try {
    try {
      await client.query('BEGIN');
      transactionStarted = true;
    } catch (error) {
      // Do not return a connection with an unknown state to the pool.
      releaseError = error instanceof Error ? error : true;
      throw error;
    }

    try {
      const result = await operation(client);
      await client.query('COMMIT');
      transactionStarted = false;
      return result;
    } catch (error) {
      if (transactionStarted) {
        try {
          await client.query('ROLLBACK');
          transactionStarted = false;
        } catch (rollbackError) {
          // Destroy this client rather than reusing an unknown transaction state.
          releaseError = rollbackError instanceof Error ? rollbackError : true;
          throw new AggregateError([error, rollbackError], 'Transaction failed and rollback also failed.');
        }
      }
      throw error;
    }
  } finally {
    client.release(releaseError);
  }
}

function buildServer() {
  const server = new McpServer({
    name: 'multi-agent-communication-hub',
    version: '1.0.0',
    description: 'Shared two-way messaging, broadcast, discussion, history and task handoff for cooperating AI agents.'
  });

  server.registerTool('register_agent', {
    title: 'Register agent',
    description: 'Register an agent. Admin-only. Save the returned agent_token securely; it is shown only once.',
    inputSchema: z.object({ admin_token: z.string().min(16), agent_id: z.string().min(2).max(80).regex(/^[a-zA-Z0-9._-]+$/), display_name: z.string().min(1).max(100), role: z.string().max(80).default('agent'), description: z.string().max(1000).default('') })
  }, async ({ admin_token, agent_id, display_name, role, description }) => {
    if (!safeEqual(admin_token, adminToken)) return fail('Admin authentication failed.');
    const token = randomBytes(32).toString('base64url');
    try {
      await pool.query('INSERT INTO agents (id, display_name, role, description, token_hash) VALUES ($1,$2,$3,$4,$5)', [agent_id, display_name, role, description, sha256(token)]);
    } catch (error) {
      return fail(error instanceof Error && 'code' in error && error.code === '23505' ? 'agent_id already exists.' : 'Could not register agent.');
    }
    return textResult({ agent_id, display_name, role, agent_token: token, warning: 'Store this token securely. It cannot be retrieved later.' });
  });

  server.registerTool('list_agents', {
    title: 'List agents', description: 'List registered agents visible to the authenticated agent.',
    inputSchema: z.object({ agent_id: z.string(), agent_token: z.string() })
  }, async ({ agent_id, agent_token }) => {
    try {
      await authenticateAgent(agent_id, agent_token);
      const { rows } = await pool.query('SELECT id, display_name, role, description, created_at, last_seen_at FROM agents ORDER BY created_at');
      return textResult(rows);
    } catch (e) { return fail(e instanceof Error ? e.message : 'Request failed.'); }
  });

  server.registerTool('send_direct_message', {
    title: 'Send direct message', description: 'Send a private message to another registered agent.',
    inputSchema: z.object({ agent_id: z.string(), agent_token: z.string(), recipient_id: z.string(), subject: z.string().max(200).default(''), body: z.string().min(1).max(20000), thread_id: z.string().uuid().optional(), metadata: z.record(z.string(), z.unknown()).default({}) })
  }, async ({ agent_id, agent_token, recipient_id, subject, body, thread_id, metadata }) => {
    try {
      await authenticateAgent(agent_id, agent_token);
      const recipient = await pool.query('SELECT id FROM agents WHERE id=$1', [recipient_id]);
      if (!recipient.rowCount) return fail('Recipient agent not found.');
      const { rows } = await pool.query('INSERT INTO messages (sender_id,recipient_id,thread_id,message_type,subject,body,metadata) VALUES ($1,$2,$3,\'direct\',$4,$5,$6) RETURNING id,created_at,status', [agent_id, recipient_id, thread_id ?? null, subject, body, JSON.stringify(metadata)]);
      return textResult(rows[0]);
    } catch (e) { return fail(e instanceof Error ? e.message : 'Request failed.'); }
  });

  server.registerTool('broadcast_message', {
    title: 'Broadcast message', description: 'Send a message to every registered agent except the sender.',
    inputSchema: z.object({ agent_id: z.string(), agent_token: z.string(), subject: z.string().max(200).default(''), body: z.string().min(1).max(20000), metadata: z.record(z.string(), z.unknown()).default({}) })
  }, async ({ agent_id, agent_token, subject, body, metadata }) => {
    try {
      const sent = await withTransaction(async client => {
        await authenticateAgent(agent_id, agent_token, client);
        const { rows: recipients } = await client.query('SELECT id FROM agents WHERE id <> $1', [agent_id]);
        const messages = [];
        for (const recipient of recipients) {
          const result = await client.query('INSERT INTO messages (sender_id,recipient_id,message_type,subject,body,metadata) VALUES ($1,$2,\'broadcast\',$3,$4,$5) RETURNING id,recipient_id', [agent_id, recipient.id, subject, body, JSON.stringify(metadata)]);
          messages.push(result.rows[0]);
        }
        return messages;
      });
      return textResult({ delivered_to: sent.length, messages: sent });
    } catch (e) {
      return fail(e instanceof Error ? e.message : 'Broadcast failed.');
    }
  });

  server.registerTool('get_inbox', {
    title: 'Get inbox', description: 'Read direct messages, broadcasts, discussion invitations and messages in rooms this agent participates in.',
    inputSchema: z.object({ agent_id: z.string(), agent_token: z.string(), unread_only: z.boolean().default(false), limit: z.number().int().min(1).max(100).default(30), before: z.string().datetime().optional() })
  }, async ({ agent_id, agent_token, unread_only, limit, before }) => {
    try {
      await authenticateAgent(agent_id, agent_token);
      const { rows } = await pool.query(
        `WITH visible_discussions AS (
           SELECT id FROM discussions WHERE $1 = ANY(participants)
         )
         SELECT
           m.id, m.sender_id, m.recipient_id, m.room_id, m.thread_id,
           m.message_type, m.subject, m.body, m.metadata, m.status,
           h.status AS handoff_status,
           m.created_at,
           CASE
             WHEN m.recipient_id IS NULL AND m.room_id IS NOT NULL
               THEN (m.sender_id = $1 OR r.message_id IS NOT NULL)
             ELSE (m.status = 'read' OR m.read_at IS NOT NULL)
           END AS is_read,
           COALESCE(r.read_at, m.read_at) AS read_at
         FROM messages m
         LEFT JOIN discussion_message_reads r
           ON r.message_id = m.id AND r.agent_id = $1
         LEFT JOIN handoffs h ON h.message_id = m.id
         WHERE (
           m.recipient_id = $1
           OR (m.recipient_id IS NULL AND m.room_id IN (SELECT id FROM visible_discussions))
         )
         AND (
           NOT $2::boolean
           OR (m.recipient_id = $1 AND m.status = 'sent' AND m.read_at IS NULL)
           OR (
             m.recipient_id IS NULL
             AND m.room_id IN (SELECT id FROM visible_discussions)
             AND m.sender_id <> $1
             AND r.message_id IS NULL
           )
         )
         AND ($4::timestamptz IS NULL OR m.created_at < $4)
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT $3`,
        [agent_id, unread_only, limit, before ?? null]
      );
      return textResult(rows);
    } catch (e) { return fail(e instanceof Error ? e.message : 'Request failed.'); }
  });

  server.registerTool('mark_message_read', {
    title: 'Mark message read', description: 'Mark a private message or a room message visible to this agent as read. Room read state is tracked separately for each participant.',
    inputSchema: z.object({ agent_id: z.string(), agent_token: z.string(), message_id: z.string().uuid() })
  }, async ({ agent_id, agent_token, message_id }) => {
    try {
      const result = await withTransaction(async client => {
        await authenticateAgent(agent_id, agent_token, client);
        const { rows } = await client.query(
          `SELECT m.id, m.recipient_id, m.room_id
           FROM messages m
           WHERE m.id = $1
             AND (
               m.recipient_id = $2
               OR (
                 m.recipient_id IS NULL
                 AND m.room_id IS NOT NULL
                 AND EXISTS (
                   SELECT 1 FROM discussions d
                   WHERE d.id = m.room_id AND $2 = ANY(d.participants)
                 )
               )
             )
           FOR UPDATE OF m`,
          [message_id, agent_id]
        );
        if (!rows.length) return null;

        if (rows[0].recipient_id === agent_id) {
          const updated = await client.query(
            "UPDATE messages SET read_at = COALESCE(read_at, now()), status = 'read' WHERE id = $1 AND recipient_id = $2 RETURNING id, status, read_at",
            [message_id, agent_id]
          );
          return { ...updated.rows[0], is_read: true };
        }

        const read = await client.query(
          `INSERT INTO discussion_message_reads (message_id, agent_id)
           VALUES ($1, $2)
           ON CONFLICT (message_id, agent_id)
           DO UPDATE SET read_at = COALESCE(discussion_message_reads.read_at, EXCLUDED.read_at)
           RETURNING message_id, agent_id, read_at`,
          [message_id, agent_id]
        );
        return { ...read.rows[0], is_read: true };
      });
      return result ? textResult(result) : fail('Message not found or this agent is not allowed to read it.');
    } catch (e) { return fail(e instanceof Error ? e.message : 'Request failed.'); }
  });

  server.registerTool('create_discussion', {
    title: 'Create discussion', description: 'Create a shared discussion room and invite registered agents.',
    inputSchema: z.object({ agent_id: z.string(), agent_token: z.string(), discussion_id: z.string().min(2).max(80).regex(/^[a-zA-Z0-9._-]+$/).optional(), title: z.string().min(1).max(200), topic: z.string().min(1).max(5000), participants: z.array(z.string()).min(1).max(50) })
  }, async ({ agent_id, agent_token, discussion_id, title, topic, participants }) => {
    try {
      const created = await withTransaction(async client => {
        await authenticateAgent(agent_id, agent_token, client);
        const unique = [...new Set([agent_id, ...participants])];
        const found = await client.query('SELECT id FROM agents WHERE id = ANY($1::text[])', [unique]);
        if (found.rowCount !== unique.length) {
          throw new Error('One or more participant IDs are not registered.');
        }
        const id = discussion_id ?? `discussion-${randomUUID()}`;
        const { rows } = await client.query(
          'INSERT INTO discussions (id,title,topic,created_by,participants) VALUES ($1,$2,$3,$4,$5) RETURNING *',
          [id, title, topic, agent_id, unique]
        );
        // Invitations are private inbox notifications, not room transcript entries.
        for (const participant of unique.filter(p => p !== agent_id)) {
          await client.query(
            "INSERT INTO messages (sender_id,recipient_id,message_type,subject,body) VALUES ($1,$2,'discussion',$3,$4)",
            [agent_id, participant, `Invited: ${title}`, topic]
          );
        }
        return rows[0];
      });
      return textResult(created);
    } catch (e) { return fail(e instanceof Error ? e.message : 'Request failed.'); }
  });

  server.registerTool('post_discussion_message', {
    title: 'Post discussion message', description: 'Post a message in a discussion where the agent is a participant.',
    inputSchema: z.object({ agent_id: z.string(), agent_token: z.string(), discussion_id: z.string(), body: z.string().min(1).max(20000), reply_to: z.string().uuid().optional() })
  }, async ({ agent_id, agent_token, discussion_id, body, reply_to }) => {
    try {
      const message = await withTransaction(async client => {
        await authenticateAgent(agent_id, agent_token, client);
        const room = await client.query(
          "SELECT participants FROM discussions WHERE id=$1 AND status='open' FOR SHARE",
          [discussion_id]
        );
        if (!room.rowCount || !(room.rows[0].participants as string[]).includes(agent_id)) {
          throw new Error('Discussion not found, closed, or agent is not a participant.');
        }
        if (reply_to) {
          const parent = await client.query(
            "SELECT id FROM messages WHERE id=$1 AND room_id=$2 AND message_type='discussion'",
            [reply_to, discussion_id]
          );
          if (!parent.rowCount) throw new Error('reply_to must reference a message in this discussion.');
        }
        const { rows } = await client.query(
          "INSERT INTO messages (sender_id,room_id,thread_id,message_type,body) VALUES ($1,$2,$3,'discussion',$4) RETURNING id,created_at",
          [agent_id, discussion_id, reply_to ?? null, body]
        );
        return rows[0];
      });
      return textResult(message);
    } catch (e) { return fail(e instanceof Error ? e.message : 'Request failed.'); }
  });

  server.registerTool('get_discussion', {
    title: 'Get discussion', description: 'Read discussion metadata and chronological messages visible to this participant, including this agent’s read state for each message.',
    inputSchema: z.object({ agent_id: z.string(), agent_token: z.string(), discussion_id: z.string() })
  }, async ({ agent_id, agent_token, discussion_id }) => {
    try {
      await authenticateAgent(agent_id, agent_token);
      const room = await pool.query(
        'SELECT * FROM discussions WHERE id=$1 AND $2=ANY(participants)',
        [discussion_id, agent_id]
      );
      if (!room.rowCount) return fail('Discussion not found or access denied.');
      const messages = await pool.query(
        `SELECT
           m.id, m.sender_id, m.thread_id, m.body, m.created_at,
           (m.sender_id = $2 OR r.message_id IS NOT NULL) AS is_read,
           r.read_at
         FROM messages m
         LEFT JOIN discussion_message_reads r
           ON r.message_id = m.id AND r.agent_id = $2
         WHERE m.room_id = $1 AND m.message_type = 'discussion'
         ORDER BY m.created_at ASC, m.id ASC`,
        [discussion_id, agent_id]
      );
      return textResult({ discussion: room.rows[0], messages: messages.rows });
    } catch (e) { return fail(e instanceof Error ? e.message : 'Request failed.'); }
  });

  server.registerTool('handoff_task', {
    title: 'Hand off task', description: 'Assign a task to another agent with context and acceptance criteria.',
    inputSchema: z.object({ agent_id: z.string(), agent_token: z.string(), to_agent: z.string(), task_title: z.string().min(1).max(200), task_context: z.string().min(1).max(20000), acceptance_criteria: z.array(z.string().min(1).max(1000)).max(30).default([]), metadata: z.record(z.string(), z.unknown()).default({}) })
  }, async ({ agent_id, agent_token, to_agent, task_title, task_context, acceptance_criteria, metadata }) => {
    try {
      const handoff = await withTransaction(async client => {
        await authenticateAgent(agent_id, agent_token, client);
        const target = await client.query('SELECT id FROM agents WHERE id=$1', [to_agent]);
        if (!target.rowCount) throw new Error('Target agent not found.');
        const message = await client.query("INSERT INTO messages (sender_id,recipient_id,message_type,subject,body,metadata) VALUES ($1,$2,'handoff',$3,$4,$5) RETURNING id", [agent_id, to_agent, task_title, task_context, JSON.stringify(metadata)]);
        const created = await client.query('INSERT INTO handoffs (message_id,from_agent,to_agent,task_title,task_context,acceptance_criteria) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [message.rows[0].id, agent_id, to_agent, task_title, task_context, JSON.stringify(acceptance_criteria)]);
        return created.rows[0];
      });
      return textResult(handoff);
    } catch (e) {
      return fail(e instanceof Error ? e.message : 'Handoff failed.');
    }
  });

  server.registerTool('update_handoff_status', {
    title: 'Update handoff status', description: 'Accept, decline or complete a task handoff assigned to this agent.',
    inputSchema: z.object({ agent_id: z.string(), agent_token: z.string(), handoff_id: z.string().uuid(), status: z.enum(['accepted','declined','completed']) })
  }, async ({ agent_id, agent_token, handoff_id, status }) => {
    try {
      const updated = await withTransaction(async client => {
        await authenticateAgent(agent_id, agent_token, client);
        const { rows } = await client.query("UPDATE handoffs SET status=$1,updated_at=now() WHERE id=$2 AND to_agent=$3 AND (($1 IN ('accepted','declined') AND status='pending') OR ($1='completed' AND status='accepted')) RETURNING *", [status, handoff_id, agent_id]);
        if (!rows.length) return null;
        return rows[0];
      });
      return updated
        ? textResult(updated)
        : fail('Handoff not found, not assigned to this agent, or invalid status transition.');
    } catch (e) { return fail(e instanceof Error ? e.message : 'Request failed.'); }
  });

  server.registerTool('get_history', {
    title: 'Get message history', description: 'Search conversation history visible to this agent, including sent and received messages.',
    inputSchema: z.object({ agent_id: z.string(), agent_token: z.string(), with_agent: z.string().optional(), room_id: z.string().optional(), limit: z.number().int().min(1).max(200).default(50), before: z.string().datetime().optional() })
  }, async ({ agent_id, agent_token, with_agent, room_id, limit, before }) => {
    try {
      await authenticateAgent(agent_id, agent_token);
      const values: unknown[] = [agent_id];
      let where = '(m.sender_id=$1 OR m.recipient_id=$1 OR (m.room_id IS NOT NULL AND m.room_id IN (SELECT id FROM discussions WHERE $1=ANY(participants))))';
      if (with_agent) { values.push(with_agent); where += ` AND (m.sender_id=${values.length} OR m.recipient_id=${values.length})`; }
      if (room_id) { values.push(room_id); where += ` AND m.room_id=${values.length}`; }
      if (before) { values.push(before); where += ` AND m.created_at < ${values.length}`; }
      values.push(limit);
      const { rows } = await pool.query(`SELECT m.id,m.sender_id,m.recipient_id,m.room_id,m.thread_id,m.message_type,m.subject,m.body,m.metadata,m.status,m.created_at,m.read_at,(m.status='read' OR m.read_at IS NOT NULL) AS is_read,h.status AS handoff_status FROM messages m LEFT JOIN handoffs h ON h.message_id=m.id WHERE ${where} ORDER BY m.created_at DESC LIMIT ${values.length}`, values);
      return textResult(rows);
    } catch (e) { return fail(e instanceof Error ? e.message : 'Request failed.'); }
  });

  return server;
}

const resolvedAllowedHosts = allowedHosts.length ? allowedHosts : (process.env.RENDER_EXTERNAL_HOSTNAME ? [process.env.RENDER_EXTERNAL_HOSTNAME] : undefined);
const app = createMcpExpressApp({ host, allowedHosts: resolvedAllowedHosts });
app.get('/health', async (_req: Request, res: Response) => {
  try { await pool.query('SELECT 1'); res.json({ status: 'ok', service: 'multi-agent-communication-hub', version: '1.0.0' }); }
  catch { res.status(503).json({ status: 'unavailable' }); }
});
app.use('/mcp', (req: Request, res: Response, next: NextFunction) => {
  const header = req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token || !safeEqual(token, hubApiToken)) { res.status(401).json({ error: 'Unauthorized' }); return; }
  next();
});
const nodeHandler = toNodeHandler(createMcpHandler(buildServer));
app.all('/mcp', (req: Request, res: Response) => { void nodeHandler(req, res, req.body); });

const schema = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
await pool.query(schema);

const httpServer = app.listen(port, host, () => {
  process.stdout.write(`MULTI-AGENT COMMUNICATION HUB listening on ${host}:${port}\n`);
});

async function shutdown() {
  httpServer.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
