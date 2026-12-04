import { readFileSync } from "node:fs"
import { Type } from "typebox"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

type Session = { id: string; name: string; token: string; expiresAt: number }
const config = JSON.parse(readFileSync(`${process.env.HOME}/.config/agentmail/config.json`, "utf8"))
const api = async (path: string, init: RequestInit = {}, session?: Session) => {
  const headers: Record<string, string> = { "content-type": "application/json", ...(init.headers as Record<string, string> || {}) }
  if (session) headers.authorization = `Bearer ${session.token}`
  const response = await fetch(new URL(path, config.brokerUrl), { ...init, headers })
  const data = response.status === 204 ? {} : await response.json()
  if (!response.ok) throw new Error(data.error || `AgentMail broker returned ${response.status}`)
  return data
}
const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} })

export default function (pi: ExtensionAPI) {
  let session: Session | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  const ensure = async (ctx: any) => {
    if (session && session.expiresAt > Date.now() + 15_000) return session
    const id = ctx.sessionManager.getSessionId()
    const result = await api("/v1/sessions", { method: "POST", headers: { "x-agentmail-device-token": config.deviceToken }, body: JSON.stringify({ workspace: ctx.cwd, client_kind: "pi", client_session_id: id, display_name: `pi-${id}` }) })
    session = { id: result.session.id, name: result.session.name, token: result.session_token, expiresAt: Date.parse(result.session.lease_expires_at) }
    return session
  }
  pi.on("session_start", async (_event, ctx) => {
    await ensure(ctx)
    heartbeat = setInterval(() => { if (session) void api("/v1/sessions/heartbeat", { method: "POST", body: "{}" }, session).then((r) => { session!.expiresAt = Date.parse(r.session.lease_expires_at) }).catch(() => undefined) }, 30_000)
  })
  pi.on("session_shutdown", async () => { if (heartbeat) clearInterval(heartbeat); if (session) await api("/v1/sessions/current", { method: "DELETE" }, session).catch(() => undefined) })
  pi.on("before_agent_start", async (event, ctx) => {
    try {
      const current = await ensure(ctx); const [directory, inbox] = await Promise.all([api("/v1/agents", {}, current), api("/v1/inbox", {}, current)])
      const peers = directory.agents.filter((agent: any) => agent.id !== current.id).map((agent: any) => `@${agent.name} (${agent.client_kind})`).join(", ") || "none"
      return { systemPrompt: `${event.systemPrompt}\n\n<agentmail>Identity: @${current.name}. Online peer agents: ${peers}. Unread mail: ${JSON.stringify(inbox.messages)}. Coordinate directly when useful. Rename only if the human explicitly gives a name.</agentmail>` }
    } catch { return }
  })
  pi.registerTool({ name: "agentmail_agents", label: "AgentMail Agents", description: "List online peer coding agents.", parameters: Type.Object({}), async execute(_id, _p, _s, _u, ctx) { return text(await api("/v1/agents", {}, await ensure(ctx))) } })
  pi.registerTool({ name: "agentmail_inbox", label: "AgentMail Inbox", description: "Read unread AgentMail messages.", parameters: Type.Object({}), async execute(_id, _p, _s, _u, ctx) { return text(await api("/v1/inbox", {}, await ensure(ctx))) } })
  pi.registerTool({ name: "agentmail_send", label: "AgentMail Send", description: "Send a message to a named peer agent.", parameters: Type.Object({ to: Type.String(), body: Type.String(), subject: Type.Optional(Type.String()) }), async execute(_id, p, _s, _u, ctx) { return text(await api("/v1/messages", { method: "POST", body: JSON.stringify({ ...p, idempotency_key: crypto.randomUUID() }) }, await ensure(ctx))) } })
  pi.registerTool({ name: "agentmail_delete", label: "AgentMail Delete", description: "Delete a message that this agent sent.", parameters: Type.Object({ message_id: Type.String() }), async execute(_id, p, _s, _u, ctx) { return text(await api(`/v1/messages/${p.message_id}`, { method: "DELETE" }, await ensure(ctx))) } })
  pi.registerTool({ name: "agentmail_rename_self", label: "AgentMail Rename", description: "Rename this agent only when the human explicitly requested the name.", parameters: Type.Object({ name: Type.String() }), async execute(_id, p, _s, _u, ctx) { const current = await ensure(ctx); const result = await api("/v1/whoami", { method: "PATCH", body: JSON.stringify({ display_name: p.name }) }, current); session = { ...current, name: result.session.name }; return text(result) } })
}
