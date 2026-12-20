/**
 * Adopt still-running sessions after this plugin is hot-reloaded.
 *
 * A session the gateway reused from the GUI is owned by the host, so stopping
 * the old Gateway instance cannot dispose it: its turn keeps running. The new
 * instance starts with an empty `chats` map, though, and the approval bridge
 * looks up the chat there. Without recovery every approval requested after a
 * reload silently falls through to the GUI only — the phone never gets a card.
 *
 * The durable session-owners store maps each gateway conversation key back to
 * its session. On start, re-create the in-memory chat for every owner whose
 * agent is live and still running, and install this instance's approval hook.
 * Idle sessions are left alone; the next inbound message reuses them normally.
 */

/** Parse a sessionKey()-style owner string back into a messenger target. */
export function targetFromOwnerKey(ownerKey) {
  const parts = String(ownerKey ?? '').split(':')
  if (parts.length < 3) return undefined
  const [platform, chatId, rawThread] = parts
  const threadId = Number(rawThread)
  if (!platform || !chatId || !Number.isInteger(threadId) || threadId < 0) return undefined
  return { platform, chatId, threadId }
}

/**
 * Rebuild in-memory chats for live, running gateway-owned sessions.
 * @returns {Array<{key: string, sessionId: string}>} recovered conversations
 */
export function recoverLiveChats(gw) {
  const recovered = []
  let owners = {}
  try {
    owners = gw.sessionOwners?.all?.() || {}
  } catch (err) {
    gw.logger?.debug?.('recoverLiveChats: owner lookup failed:', err?.message || err)
    return recovered
  }
  const agents = gw.ctx?.get?.('agents') || gw.ctx?.agents
  if (typeof agents?.get !== 'function') return recovered
  for (const [sessionId, ownerKey] of Object.entries(owners)) {
    if (!sessionId || !ownerKey || gw.chats.has(ownerKey)) continue
    const target = targetFromOwnerKey(ownerKey)
    if (!target) continue
    let agent
    try {
      agent = agents.get(sessionId)
    } catch {
      continue
    }
    if (!agent?.session || String(agent.session.id) !== String(sessionId)) continue
    // Only a turn that is actually in flight needs this instance's approval
    // hook. Dormant sessions are adopted lazily by the next message.
    if (agent.status !== 'running') continue
    const chat = {
      key: ownerKey,
      agent,
      dispose: async () => { /* owned by the host / kept alive across reload */ },
      busy: Promise.resolve(),
      lastUsed: Date.now(),
      abort: undefined,
      pendingMedia: [],
      turnActive: true,
      sessionAllowlist: new Set(),
      target: { platform: target.platform, chatId: target.chatId, threadId: target.threadId },
      recovered: true,
    }
    gw.chats.set(ownerKey, chat)
    // The still-running turn was started by the previous gateway instance on
    // behalf of Telegram, so this instance must also route its approvals there.
    gw.turnOrigin?.set(String(sessionId), 'telegram')
    gw.sessionToChat?.set(String(sessionId), ownerKey)
    gw.sessionToThread?.set(String(sessionId), { chatId: target.chatId, threadId: target.threadId })
    gw.threadToSession?.set(`${target.chatId}:${target.threadId}`, String(sessionId))
    try {
      gw.hookResumedAgent?.(agent, ownerKey)
    } catch (err) {
      gw.logger?.debug?.('recoverLiveChats: hook failed:', err?.message || err)
    }
    recovered.push({ key: ownerKey, sessionId: String(sessionId) })
    try {
      gw.logSessionEvent?.(`recover.live(${sessionId})`, null)
    } catch { /* diagnostics are best-effort */ }
  }
  return recovered
}
