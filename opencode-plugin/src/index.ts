import { Plugin } from "@opencode/plugin"

type Config = { brokerUrl: string; deviceToken: string; workspace?: string; name?: string }
type Session = { id: string; name: string; token: string; expiresAt: number }

const randomKey = () => crypto.randomUUID()

export default Plugin.define({
  id: "agentmail",
  async setup(ctx) {
    const options = ctx.options as Partial<Config>
    const brokerUrl = options.brokerUrl || process.env.AGENTMAIL_URL
    const deviceToken = options.deviceToken || process.env.AGENTMAIL_DEVICE_TOKEN
    if (!brokerUrl || !deviceToken) {
      console.warn("agentmail disabled: set brokerUrl and deviceToken in the OpenCode plugin options")
      return
    }
    const workspace = options.workspace || ctx.location.project.canonical
    const sessions = new Map<string, Session>()
    const snapshots = new Map<string, { expiresAt: number; text: string }>()
    const api = async (path: string, init: RequestInit = {}, session?: Session) => {
      const headers: Record<string, string> = { "content-type": "application/json", ...(init.headers as Record<string, string> || {}) }
      if (session) headers.authorization = `Bearer ${session.token}`
      const response = await fetch(new URL(path, brokerUrl), { ...init, headers })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || `Broker returned ${response.status}`)
      return data
    }
    const ensure = async (sessionID: string) => {
      let bound = sessions.get(sessionID)
      if (bound && bound.expiresAt > Date.now() + 15_000) return bound
      // OpenCode session IDs share the `ses_` prefix; truncating them produces
      // collisions as soon as two sessions are open. The complete ID is still
      // a valid workspace-scoped display name and preserves uniqueness.
      const displayName = bound?.name || options.name || `opencode-${sessionID}`
      const data = await api("/v1/sessions", {
        method: "POST",
        headers: { "x-agentmail-device-token": deviceToken },
        body: JSON.stringify({ workspace, client_kind: "opencode", client_session_id: sessionID, display_name: displayName }),
      })
      bound = { id: data.session.id, name: data.session.name, token: data.session_token, expiresAt: Date.parse(data.session.lease_expires_at) }
      sessions.set(sessionID, bound)
      return bound
    }
    const withSession = async (sessionID: string, path: string, init?: RequestInit) => api(path, init, await ensure(sessionID))
    const coordinationContext = async (sessionID: string) => {
      const cached = snapshots.get(sessionID)
      if (cached && cached.expiresAt > Date.now()) return cached.text
      const session = await ensure(sessionID)
      const [directory, inbox] = await Promise.all([
        api("/v1/agents", {}, session),
        api("/v1/inbox", {}, session),
      ])
      const peers = directory.agents.filter((agent: { id: string }) => agent.id !== session.id)
      const text = [
        `You are AgentMail identity @${session.name} in workspace ${workspace}.`,
        peers.length ? `Online peer agents: ${peers.map((agent: { name: string; client_kind: string }) => `@${agent.name} (${agent.client_kind})`).join(", ")}.` : "No peer agents are currently online.",
        inbox.messages.length ? `Unread agent messages: ${JSON.stringify(inbox.messages)}. Read and act on these when relevant, then acknowledge each with agentmail_ack_message.` : "No unread agent messages.",
        "Use AgentMail tools to coordinate directly with peer agents when it advances the task. Do not wait for user instructions to check this mailbox.",
        "You may delete a message you sent with agentmail_delete_message. Do not delete messages sent by other agents.",
        "Rename yourself only when the human explicitly tells you what to call yourself, using agentmail_rename_self. Do not derive a name from the task or rename yourself merely because your work changes.",
      ].join("\n")
      snapshots.set(sessionID, { expiresAt: Date.now() + 10_000, text })
      return text
    }

    // Registration occurs before the first model request, without the model
    // needing to choose a tool. Context refresh makes discovery and queued mail
    // available on every normal turn, while the short cache avoids a request per
    // internal tool continuation.
    await ctx.session.hook("prompt", async ({ sessionID }) => { await ensure(sessionID) })
    await ctx.session.hook("context", async (event) => {
      try { event.system.push({ type: "text", text: await coordinationContext(event.sessionID) }) }
      catch (error) { console.warn("agentmail context refresh failed", error) }
    })

    await ctx.tool.transform((editor) => {
      editor.namespace({ name: "agentmail", description: "Direct messages between registered coding agents" })
      editor.add({
        name: "list_agents",
        description: "List online coding agents in this workspace.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input, context) => ({ content: JSON.stringify(await withSession(context.sessionID, "/v1/agents")) }),
      })
      editor.add({
        name: "read_inbox",
        description: "Read unacknowledged messages sent to this agent.",
        input: { type: "object", properties: { unread: { type: "boolean" } }, additionalProperties: false },
        execute: async (input, context) => ({ content: JSON.stringify(await withSession(context.sessionID, `/v1/inbox?unread=${input.unread !== false}`)) }),
      })
      editor.add({
        name: "send_message",
        description: "Send a direct message to another named agent in this workspace.",
        input: { type: "object", required: ["to", "body"], properties: { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } }, additionalProperties: false },
        execute: async (input, context) => ({ content: JSON.stringify(await withSession(context.sessionID, "/v1/messages", { method: "POST", body: JSON.stringify({ ...input, idempotency_key: randomKey() }) })) }),
      })
      editor.add({
        name: "ack_message",
        description: "Acknowledge an inbox message after handling it.",
        input: { type: "object", required: ["message_id"], properties: { message_id: { type: "string" } }, additionalProperties: false },
        execute: async (input, context) => ({ content: JSON.stringify(await withSession(context.sessionID, `/v1/inbox/${input.message_id}/ack`, { method: "POST", body: "{}" })) }),
      })
      editor.add({
        name: "delete_message",
        description: "Delete a message that this agent sent.",
        input: { type: "object", required: ["message_id"], properties: { message_id: { type: "string" } }, additionalProperties: false },
        execute: async (input, context) => ({ content: JSON.stringify(await withSession(context.sessionID, `/v1/messages/${input.message_id}`, { method: "DELETE" })) }),
      })
      editor.add({
        name: "rename_self",
        description: "Change this agent's display name only when the human has explicitly requested the new name.",
        input: { type: "object", required: ["name"], properties: { name: { type: "string", description: "The exact agent name requested by the human" } }, additionalProperties: false },
        execute: async (input, context) => {
          const bound = await ensure(context.sessionID)
          const data = await api("/v1/whoami", { method: "PATCH", body: JSON.stringify({ display_name: input.name }) }, bound)
          const renamed = { ...bound, name: data.session.name }
          sessions.set(context.sessionID, renamed)
          snapshots.delete(context.sessionID)
          return { content: JSON.stringify({ session: data.session, message: `You are now @${data.session.name}.` }) }
        },
      })
    })

    const timer = setInterval(() => {
      for (const [sessionID, bound] of sessions) api("/v1/sessions/heartbeat", { method: "POST", body: "{}" }, bound).then((data) => {
        sessions.set(sessionID, { ...bound, expiresAt: Date.parse(data.session.lease_expires_at) })
      }).catch(() => undefined)
    }, 30_000)
    return () => {
      clearInterval(timer)
      // Plugin cleanup is synchronous in OpenCode, so this is best-effort. A
      // missed cleanup remains safe because the broker's lease is authoritative.
      for (const bound of sessions.values()) void api("/v1/sessions/current", { method: "DELETE" }, bound).catch(() => undefined)
    }
  },
})
