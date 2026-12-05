import crypto from "node:crypto";
import Database from "better-sqlite3";
import Fastify from "fastify";

const port = Number(process.env.PORT || 8080);
const leaseSeconds = Number(process.env.SESSION_LEASE_SECONDS || 90);
const adminToken = process.env.AGENTMAIL_ADMIN_TOKEN;
if (!adminToken) throw new Error("AGENTMAIL_ADMIN_TOKEN is required");

const db = new Database(process.env.DATABASE_PATH || "agentmail.sqlite");
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.exec(`
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id),
  workspace TEXT NOT NULL, client_kind TEXT NOT NULL, client_session_id TEXT NOT NULL,
  display_name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, lease_expires_at TEXT NOT NULL,
  UNIQUE(device_id, workspace, client_kind, client_session_id),
  UNIQUE(workspace, display_name COLLATE NOCASE)
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL,
  sender_session_id TEXT NOT NULL REFERENCES sessions(id),
  recipient_session_id TEXT NOT NULL REFERENCES sessions(id),
  subject TEXT NOT NULL, body TEXT NOT NULL, idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL, acknowledged_at TEXT,
  UNIQUE(sender_session_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS messages_recipient_idx ON messages(recipient_session_id, acknowledged_at, created_at);
`);
// Older databases have no place to keep a chosen name after a session goes
// offline. Add the column without rebuilding the table.
if (!db.prepare("PRAGMA table_info(sessions)").all().some((column) => column.name === "preferred_name")) {
  db.exec("ALTER TABLE sessions ADD COLUMN preferred_name TEXT");
}

const app = Fastify({ logger: true });
// DELETE calls carry a JSON content type but no body. Accept an empty body as
// an empty object instead of rejecting the request.
app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
  if (!body) return done(null, {});
  try { done(null, JSON.parse(body)); }
  catch (error) { error.statusCode = 400; done(error); }
});
const now = () => new Date().toISOString();
const id = () => crypto.randomUUID();
const token = () => crypto.randomBytes(32).toString("base64url");
const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
const lease = () => new Date(Date.now() + leaseSeconds * 1000).toISOString();
const tombstone = (session) => `expired-${session.id}`;
// An offline session must not keep its name reserved. Move that name to a
// tombstone and remember it so the same session can reclaim it on reconnect.
function releaseName(workspace, name, exceptID) {
  const holder = db.prepare("SELECT id, display_name FROM sessions WHERE workspace=? AND display_name=? COLLATE NOCASE AND lease_expires_at < ? AND id<>?").get(workspace, name, now(), exceptID);
  if (!holder) return;
  db.prepare("UPDATE sessions SET display_name=?, preferred_name=? WHERE id=?").run(tombstone(holder), holder.display_name, holder.id);
}
function reclaimName(session) {
  if (!session.preferred_name || !session.display_name.startsWith("expired-")) return session.display_name;
  const taken = db.prepare("SELECT id FROM sessions WHERE workspace=? AND display_name=? COLLATE NOCASE AND id<>?").get(session.workspace, session.preferred_name, session.id);
  if (taken) return session.display_name;
  db.prepare("UPDATE sessions SET display_name=? WHERE id=?").run(session.preferred_name, session.id);
  return session.preferred_name;
}

function fail(reply, code, message) {
  return reply.code(code).send({ error: message });
}
function bearer(request) {
  const value = request.headers.authorization;
  return typeof value === "string" && value.startsWith("Bearer ") ? value.slice(7) : undefined;
}
function requireSession(request, reply) {
  const value = bearer(request);
  if (!value) { fail(reply, 401, "Missing session credential"); return null; }
  const session = db.prepare("SELECT * FROM sessions WHERE token_hash = ?").get(hash(value));
  if (!session) { fail(reply, 401, "Invalid session credential"); return null; }
  const expires = new Date(session.lease_expires_at).getTime();
  if (expires < Date.now()) { fail(reply, 401, "Session lease expired; register again"); return null; }
  return session;
}
function publicSession(row) {
  return { id: row.id, name: row.display_name, client_kind: row.client_kind, workspace: row.workspace, last_seen_at: row.last_seen_at, lease_expires_at: row.lease_expires_at };
}
function validName(value) {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(value);
}

app.get("/healthz", async () => ({ ok: true }));

app.post("/v1/devices", async (request, reply) => {
  if (bearer(request) !== adminToken) return fail(reply, 401, "Invalid administrator token");
  const name = request.body?.name;
  if (typeof name !== "string" || !name.trim()) return fail(reply, 400, "A device name is required");
  const deviceToken = token();
  const created = now();
  const device = { id: id(), name: name.trim(), token_hash: hash(deviceToken), created_at: created };
  db.prepare("INSERT INTO devices (id,name,token_hash,created_at) VALUES (@id,@name,@token_hash,@created_at)").run(device);
  return reply.code(201).send({ device_id: device.id, device_token: deviceToken });
});

app.post("/v1/sessions", async (request, reply) => {
  const deviceToken = request.headers["x-agentmail-device-token"];
  if (typeof deviceToken !== "string") return fail(reply, 401, "Missing device token");
  const device = db.prepare("SELECT * FROM devices WHERE token_hash = ? AND revoked_at IS NULL").get(hash(deviceToken));
  if (!device) return fail(reply, 401, "Invalid device token");
  const { workspace, client_kind, client_session_id, display_name } = request.body || {};
  if (![workspace, client_kind, client_session_id].every((value) => typeof value === "string" && value.length > 0)) return fail(reply, 400, "workspace, client_kind, and client_session_id are required");
  if (!validName(display_name)) return fail(reply, 400, "display_name must be 1-63 letters, numbers, underscores, or dashes");
  const existing = db.prepare("SELECT * FROM sessions WHERE device_id=? AND workspace=? AND client_kind=? AND client_session_id=?").get(device.id, workspace, client_kind, client_session_id);
  const stamp = now();
  const expires = lease();
  const sessionToken = token();
  try {
    if (existing) {
      const name = reclaimName(existing);
      db.prepare("UPDATE sessions SET last_seen_at=?, lease_expires_at=?, token_hash=? WHERE id=?").run(stamp, expires, hash(sessionToken), existing.id);
      return reply.send({ session: publicSession({ ...existing, display_name: name, last_seen_at: stamp, lease_expires_at: expires }), session_token: sessionToken, reused: true });
    }
    releaseName(workspace, display_name, "");
    const session = { id: id(), device_id: device.id, workspace, client_kind, client_session_id, display_name, preferred_name: display_name, token_hash: hash(sessionToken), created_at: stamp, last_seen_at: stamp, lease_expires_at: expires };
    db.prepare(`INSERT INTO sessions (id,device_id,workspace,client_kind,client_session_id,display_name,preferred_name,token_hash,created_at,last_seen_at,lease_expires_at)
      VALUES (@id,@device_id,@workspace,@client_kind,@client_session_id,@display_name,@preferred_name,@token_hash,@created_at,@last_seen_at,@lease_expires_at)`).run(session);
    return reply.code(201).send({ session: publicSession(session), session_token: sessionToken, reused: false });
  } catch (error) {
    if (String(error).includes("UNIQUE constraint failed: sessions.workspace, sessions.display_name")) return fail(reply, 409, "That name is already in use in this workspace");
    throw error;
  }
});

app.post("/v1/sessions/heartbeat", async (request, reply) => {
  const session = requireSession(request, reply); if (!session || session.error) return;
  const stamp = now(); const expires = lease();
  db.prepare("UPDATE sessions SET last_seen_at=?, lease_expires_at=? WHERE id=?").run(stamp, expires, session.id);
  return { session: publicSession({ ...session, last_seen_at: stamp, lease_expires_at: expires }) };
});
// This is a presence operation, not deletion. Keeping the row preserves the
// immutable identity, chosen name, and mailbox if the same OpenCode session
// reconnects later.
app.delete("/v1/sessions/current", async (request, reply) => {
  const session = requireSession(request, reply); if (!session || session.error) return;
  db.prepare("UPDATE sessions SET lease_expires_at=?, preferred_name=CASE WHEN display_name LIKE 'expired-%' THEN preferred_name ELSE display_name END, display_name=? WHERE id=?").run(now(), tombstone(session), session.id);
  return reply.code(204).send();
});
app.get("/v1/whoami", async (request, reply) => {
  const session = requireSession(request, reply); if (!session || session.error) return;
  return { session: publicSession(session) };
});
app.get("/v1/agents", async (request, reply) => {
  const session = requireSession(request, reply); if (!session || session.error) return;
  const agents = db.prepare("SELECT * FROM sessions WHERE workspace=? AND lease_expires_at >= ? ORDER BY display_name COLLATE NOCASE").all(session.workspace, now());
  return { agents: agents.map(publicSession) };
});
app.patch("/v1/whoami", async (request, reply) => {
  const session = requireSession(request, reply); if (!session || session.error) return;
  const name = request.body?.display_name;
  if (!validName(name)) return fail(reply, 400, "Invalid display_name");
  releaseName(session.workspace, name, session.id);
  try { db.prepare("UPDATE sessions SET display_name=?, preferred_name=? WHERE id=?").run(name, name, session.id); }
  catch (error) { if (String(error).includes("UNIQUE constraint failed")) return fail(reply, 409, "That name is already in use in this workspace"); throw error; }
  return { session: publicSession({ ...session, display_name: name }) };
});
app.post("/v1/messages", async (request, reply) => {
  const sender = requireSession(request, reply); if (!sender || sender.error) return;
  const { to, subject = "", body, idempotency_key } = request.body || {};
  if (!validName(to) || typeof body !== "string" || !body.trim() || typeof idempotency_key !== "string" || idempotency_key.length < 8) return fail(reply, 400, "to, non-empty body, and an idempotency_key of at least 8 characters are required");
  const previous = db.prepare("SELECT * FROM messages WHERE sender_session_id=? AND idempotency_key=?").get(sender.id, idempotency_key);
  if (previous) return { message: previous, idempotent: true };
  const recipient = db.prepare("SELECT * FROM sessions WHERE workspace=? AND display_name=? COLLATE NOCASE AND lease_expires_at >= ?").get(sender.workspace, to, now());
  if (!recipient) return fail(reply, 404, "Recipient not found in this workspace");
  const message = { id: id(), workspace: sender.workspace, sender_session_id: sender.id, recipient_session_id: recipient.id, subject: String(subject).slice(0, 200), body, idempotency_key, created_at: now() };
  db.prepare(`INSERT INTO messages (id,workspace,sender_session_id,recipient_session_id,subject,body,idempotency_key,created_at)
    VALUES (@id,@workspace,@sender_session_id,@recipient_session_id,@subject,@body,@idempotency_key,@created_at)`).run(message);
  return reply.code(201).send({ message: { ...message, to: recipient.display_name }, idempotent: false });
});
app.get("/v1/inbox", async (request, reply) => {
  const session = requireSession(request, reply); if (!session || session.error) return;
  const unread = request.query?.unread !== "false";
  const sql = `SELECT m.*, s.display_name AS sender_name FROM messages m JOIN sessions s ON s.id=m.sender_session_id WHERE m.recipient_session_id=? ${unread ? "AND m.acknowledged_at IS NULL" : ""} ORDER BY m.created_at`;
  return { messages: db.prepare(sql).all(session.id) };
});
app.post("/v1/inbox/:id/ack", async (request, reply) => {
  const session = requireSession(request, reply); if (!session || session.error) return;
  const result = db.prepare("UPDATE messages SET acknowledged_at=COALESCE(acknowledged_at, ?) WHERE id=? AND recipient_session_id=?").run(now(), request.params.id, session.id);
  if (!result.changes) {
    const message = db.prepare("SELECT id FROM messages WHERE id=? AND recipient_session_id=?").get(request.params.id, session.id);
    if (!message) return fail(reply, 404, "Message not found");
  }
  return { ok: true };
});
// Only the sender may delete a message. A repeated delete is safe: it reports
// that no message changed.
app.delete("/v1/messages/:id", async (request, reply) => {
  const sender = requireSession(request, reply); if (!sender || sender.error) return;
  const result = db.prepare("DELETE FROM messages WHERE id=? AND sender_session_id=?").run(request.params.id, sender.id);
  return { ok: true, deleted: result.changes > 0 };
});

app.setErrorHandler((error, _request, reply) => {
  app.log.error(error);
  const status = error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
  reply.code(status).send({ error: status === 500 ? "Internal server error" : error.message });
});
await app.listen({ port, host: "0.0.0.0" });
