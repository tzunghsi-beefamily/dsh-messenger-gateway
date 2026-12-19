import { t } from './locales/index.js'
import { escapeHtml } from './telegram-format.js'

/**
 * Fork approval bridge (Telegram + GUI in parallel).
 *
 * Upstream's `answerApproval` waits on the Telegram buttons only. When a GUI
 * window has the same session open, the GUI registers its own
 * `approval/request` answerer too — and with a plain `next()` waterfall that
 * answerer can claim the request first, so the phone never sees it. The user
 * driving a session from Telegram is away from the screen, so Telegram must
 * always be asked: both answerers run concurrently, the first definitive
 * answer wins, and nobody answering falls back to the chain result.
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
  if (chat.sessionAllowlist?.has(tool)) {
    return 'allowed-once'
  }
  const sensitivity = tg.approvalsSensitivity || 'mutations'
  if (sensitivity === 'mutations' && isSafeReadOnlyTool(tool)) {
    return 'allowed-once'
  }

  // Same request, GUI/other answerers: start it right away so an on-screen
  // dialog still appears instead of waiting for the phone.
  const others = (async () => {
    try {
      return normalizeOutcome(await next())
    } catch (err) {
      gw.logger?.debug?.('approval: other answerers failed:', err?.message || err)
      return 'unavailable'
    }
  })()

  const telegram = (async () => {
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
      if (result?.buttonId === 'allow_once' || result?.buttonId === 'allow') return 'allowed-once'
      if (result?.buttonId === 'allow_session') {
        if (!chat.sessionAllowlist) chat.sessionAllowlist = new Set()
        chat.sessionAllowlist.add(tool)
        return 'allowed-once'
      }
      if (result?.buttonId === 'steer') {
        try {
          const tgAdapter = gw.adapters?.get ? gw.adapters.get('telegram') : gw.adapters?.telegram
          await tgAdapter?.sendTo?.(chat.target.chatId, { text: t('ask.steer_prompt', {}, locale) }, { threadId: chat.target.threadId || 0 })
        } catch { /* best effort prompt */ }
        return 'rejected'
      }
      if (result?.buttonId === 'deny' || result?.buttonId === 'reject') return 'rejected'
    } catch (err) {
      gw.logger?.debug?.('approval: telegram ask failed:', err?.message || err)
    }
    // Nobody answered on the phone: leave the decision to the other answerers.
    return undefined
  })()

  return new Promise((resolve) => {
    let settled = false
    let othersDone = false
    let othersOutcome = 'unavailable'
    let telegramDone = false
    let telegramOutcome
    const finish = (outcome) => {
      if (settled) return
      settled = true
      resolve(outcome)
    }
    const check = () => {
      // A definitive answer from either side decides immediately.
      if (telegramDone && telegramOutcome) finish(telegramOutcome)
      else if (othersDone && othersOutcome !== 'unavailable') finish(othersOutcome)
      // Neither side could answer: report the chain's result (usually
      // 'unavailable' → fail closed) instead of hanging the turn.
      else if (telegramDone && othersDone) finish(othersOutcome)
    }
    telegram.then((outcome) => {
      telegramDone = true
      telegramOutcome = outcome
      check()
    }, () => {
      telegramDone = true
      check()
    })
    others.then((outcome) => {
      othersDone = true
      othersOutcome = outcome
      check()
    }, () => {
      othersDone = true
      check()
    })
  })
}
