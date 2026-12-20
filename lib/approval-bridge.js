import { t } from './locales/index.js'
import { escapeHtml } from './telegram-format.js'

/**
 * Fork approval bridge (Telegram first, GUI as fallback).
 *
 * Upstream's `answerApproval` waits on the Telegram buttons only. When a GUI
 * window has the same session open, the GUI registers its own
 * `approval/request` answerer too — and with a plain `next()` waterfall that
 * answerer can claim the request first, so the phone never sees it.
 *
 * The fork used to call both answerers in parallel. That showed a desktop
 * dialog as well, and once Telegram answered the desktop dialog stayed open:
 * DSH's GUI only withdraws its pending approval when the tool request itself
 * is aborted, which would also cancel the answer we already accepted.
 *
 * So for a Telegram-driven chat the Telegram card is asked first and the rest
 * of the waterfall (the GUI) is not invoked while that card is pending. If
 * Telegram cannot deliver or nobody answers there, `next()` is called so the
 * desktop can still decide. Typing in Telegram therefore never opens a second
 * unanswered modal on the desktop.
 */

export function formatApprovalCard(req, locale = "en") {
  const tool = req.toolName || "tool"
  const reason = req.reason ? `\n<i>${escapeHtml(req.reason)}</i>` : ""
  let detail = ""
  const input = req.input

  if (input && typeof input === "object") {
    const cmd = input.CommandLine || input.command || input.cmd
    if (typeof cmd === "string" && cmd.trim()) {
      detail = `\n<pre><code class="language-bash">${escapeHtml(cmd.trim().slice(0, 800))}</code></pre>`
    } else if (typeof input.Path === "string" && (input.Replacement !== undefined || input.Target !== undefined)) {
      const path = input.Path
      const target = String(input.Target ?? "")
      const repl = String(input.Replacement ?? "")
      const fileBasename = path.split(/[\/\\]/).pop() || "file"
      const diffLines = [
        `--- a/${fileBasename}`,
        `+++ b/${fileBasename}`,
      ]
      if (target) {
        for (const line of target.slice(0, 400).split("\n")) diffLines.push(`- ${line}`)
      }
      if (repl) {
        for (const line of repl.slice(0, 400).split("\n")) diffLines.push(`+ ${line}`)
      }
      detail = `\n<b>File:</b> <code>${escapeHtml(path)}</code>\n<pre><code class="language-diff">${escapeHtml(diffLines.join("\n"))}</code></pre>`
    } else if (typeof input.Path === "string" && typeof input.Content === "string") {
      const path = input.Path
      const snippet = input.Content.slice(0, 500)
      detail = `\n<b>File:</b> <code>${escapeHtml(path)}</code>\n<pre><code>${escapeHtml(snippet)}</code></pre>`
    } else {
      try {
        const jsonStr = JSON.stringify(input, null, 2)
        detail = `\n<pre><code>${escapeHtml(jsonStr.slice(0, 500))}</code></pre>`
      } catch { /* safe JSON fallback */ }
    }
  }

  return t("ask.confirm_title", { tool: escapeHtml(tool), reason: reason + detail }, locale, { escape: false })
}

// Read-only allowlist for the "mutations" sensitivity (#203): everything NOT
// matching this allowlist (unknown tools, MCP tools, network and send tools)
// requires explicit user confirmation. Anything that mutates, sends, or
// executes can never be in the safe set regardless of its name.
const SAFE_READ_ONLY_TOOLS = new Set([
  "read_file", "read_many_files", "list_files", "list_dir",
  "glob", "grep", "doc_search", "view", "show",
])
const SAFE_READ_ONLY_PREFIX = /^(read|list|get|view|show|describe)[_-]/i
const UNSAFE_HINT = /(write|replace|edit|delete|remove|create|patch|send|post|put|exec|run|deploy|install|apply|curl|wget|fetch|http|schedule|email)/i

/** True when a tool is recognizably read-only and safe to run unconfirmed. */
export function isSafeReadOnlyTool(toolName) {
  if (!toolName) return false
  const t = String(toolName)
  if (UNSAFE_HINT.test(t)) return false
  return SAFE_READ_ONLY_TOOLS.has(t) || SAFE_READ_ONLY_PREFIX.test(t)
}

const APPROVAL_OUTCOMES = new Set(['allowed-once', 'rejected', 'cancelled', 'unavailable'])
const normalizeOutcome = (value) => (APPROVAL_OUTCOMES.has(value) ? value : 'unavailable')

export async function answerApproval(gw, chatKeyValue, req, next) {
  let tg = {}
  try { tg = gw.tg ? gw.tg() : (gw.config?.telegram || {}) } catch { /* keep defaults */ }
  if (tg.approvalsEnabled === false || tg.approvalsSensitivity === 'disabled') {
    return 'allowed-once'
  }
  const tool = req.toolName || 'tool'
  let chat
  try {
    chat = gw.chats.get(chatKeyValue)
  } catch (err) {
    gw.logger?.debug?.('approval: chat lookup failed:', err?.message || err)
  }
  if (!chat?.target) return next()
  // Route by who started THIS turn, not by which session was once attached.
  // The approval hook stays on the agent after a Telegram-driven turn; when
  // the user later types directly in the desktop GUI on that same session,
  // the turn origin is 'gui' and Telegram must stay silent.
  const originSessionId = String(req?.agent?.session?.id ?? '')
  if (gw.turnOrigin?.get?.(originSessionId) !== 'telegram') return next()
  if (chat.sessionAllowlist?.has(tool)) {
    return 'allowed-once'
  }
  const sensitivity = tg.approvalsSensitivity || 'mutations'
  if (sensitivity === 'mutations' && isSafeReadOnlyTool(tool)) {
    return 'allowed-once'
  }

  let telegramOutcome
  try {
    const locale = gw.resolveLocale ? gw.resolveLocale(chat.target) : 'en'
    const text = formatApprovalCard(req, locale)
    const buttons = [
      [
        { id: 'allow_once', text: t('ask.allow_once', {}, locale) },
        { id: 'deny', text: t('ask.deny', {}, locale) },
      ],
      [
        { id: 'steer', text: t('ask.steer', {}, locale) },
        { id: 'allow_session', text: t('ask.allow_session', {}, locale) },
      ],
    ]
    const timeoutMs = Number(tg.approvalsTimeoutMs) || 300_000
    const result = await gw.messengerAsk(chat.target, { text, buttons }, timeoutMs)
    if (result?.buttonId === 'allow_once' || result?.buttonId === 'allow') telegramOutcome = 'allowed-once'
    else if (result?.buttonId === 'allow_session') {
      if (!chat.sessionAllowlist) chat.sessionAllowlist = new Set()
      chat.sessionAllowlist.add(tool)
      telegramOutcome = 'allowed-once'
    } else if (result?.buttonId === 'steer') {
      try {
        const tgAdapter = gw.adapters?.get ? gw.adapters.get('telegram') : gw.adapters?.telegram
        await tgAdapter?.sendTo?.(chat.target.chatId, { text: t('ask.steer_prompt', {}, locale) }, { threadId: chat.target.threadId || 0 })
      } catch { /* best effort prompt */ }
      telegramOutcome = 'rejected'
    } else if (result?.buttonId === 'deny' || result?.buttonId === 'reject') telegramOutcome = 'rejected'
  } catch (err) {
    gw.logger?.debug?.('approval: telegram ask failed:', err?.message || err)
    // A hot reload/disable stops this Gateway instance and rejects its pending
    // Telegram asks with "gateway stopped". That is OUR lifecycle event, not a
    // failure of the Telegram channel: falling back to the GUI here is what
    // made Telegram approvals suddenly pop up on the desktop mid-reload.
    // Fail closed as cancelled; the replacement instance recovers new turns.
    if (gw.stopped === true || /^gateway stopped$/i.test(String(err?.message || err))) {
      telegramOutcome = 'cancelled'
    }
  }
  // The Telegram card answered (or was explicitly handled): do NOT call next().
  // Calling the GUI answerer now would leave a desktop dialog waiting for a
  // request that is already settled. Only fall back when Telegram could not
  // give a definitive outcome (send failure / timeout / no answer). Shutdown
  // during a reload is explicitly 'cancelled' above and never reaches next().
  if (telegramOutcome) return telegramOutcome
  try {
    return normalizeOutcome(await next())
  } catch (err) {
    gw.logger?.debug?.('approval: other answerers failed:', err?.message || err)
    return 'unavailable'
  }
}
