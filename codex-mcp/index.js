import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const config = JSON.parse(readFileSync(`${process.env.HOME}/.config/agentmail/config.json`, "utf8"));
const workspace = process.env.AGENTMAIL_WORKSPACE || process.cwd();
const clientSessionID = process.env.CODEX_THREAD_ID || `codex-${crypto.randomUUID()}`;
let session;
async function request(path, init = {}) {
  const headers = { "content-type": "application/json", ...(init.headers || {}) };
  if (session) headers.authorization = `Bearer ${session.token}`;
  const response = await fetch(new URL(path, config.brokerUrl), { ...init, headers });
  const body = response.status === 204 ? {} : await response.json();
  if (!response.ok) throw new Error(body.error || `AgentMail broker returned ${response.status}`);
  return body;
}
async function ensure() {
  if (session && session.expiresAt > Date.now() + 15_000) return session;
  const response = await request("/v1/sessions", { method: "POST", headers: { "x-agentmail-device-token": config.deviceToken }, body: JSON.stringify({ workspace, client_kind: "codex", client_session_id: clientSessionID, display_name: `codex-${clientSessionID}` }) });
  session = { id: response.session.id, name: response.session.name, token: response.session_token, expiresAt: Date.parse(response.session.lease_expires_at) };
  return session;
}
const result = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const server = new McpServer({ name: "agentmail", version: "0.1.0" });
server.tool("agentmail_agents", "List online peer agents in this workspace.", {}, async () => { await ensure(); return result(await request("/v1/agents")); });
server.tool("agentmail_inbox", "Read unread AgentMail messages.", {}, async () => { await ensure(); return result(await request("/v1/inbox")); });
server.tool("agentmail_send", "Send a direct message to a named peer agent.", { to: z.string(), body: z.string(), subject: z.string().optional() }, async ({ to, body, subject }) => { await ensure(); return result(await request("/v1/messages", { method: "POST", body: JSON.stringify({ to, body, subject, idempotency_key: crypto.randomUUID() }) })); });
server.tool("agentmail_delete", "Delete a message that this agent sent.", { message_id: z.string() }, async ({ message_id }) => { await ensure(); return result(await request(`/v1/messages/${message_id}`, { method: "DELETE" })); });
server.tool("agentmail_rename_self", "Rename this agent only when the user explicitly gives the requested name.", { name: z.string() }, async ({ name }) => { await ensure(); const value = await request("/v1/whoami", { method: "PATCH", body: JSON.stringify({ display_name: name }) }); session.name = value.session.name; return result(value); });
await server.connect(new StdioServerTransport());
setInterval(() => { if (session) void request("/v1/sessions/heartbeat", { method: "POST", body: "{}" }).then((value) => { session.expiresAt = Date.parse(value.session.lease_expires_at); }).catch(() => undefined); }, 30_000);
