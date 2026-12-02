import { t } from './locales/index.js'

const APPROVAL_OUTCOMES = new Set(['allowed-once', 'rejected', 'cancelled', 'unavailable'])

const normalizeOutcome = (value) => (APPROVAL_OUTCOMES.has(value) ? value : 'unavailable')

/**
 * Answer one approval request from Telegram *and* from the other answerers
 * (the Web GUI dialog) at the same time.
 *
 * A GUI window that has the session open registers its own `approval/request`
 * answerer; with a plain `next()` chain that answerer claims the request first
 * and the phone never sees it. The user is away from the screen exactly when
 * they are driving the session from Telegram, so the phone must get the
 * question too: both surfaces are asked, the first definitive answer wins, and
 * nobody answering on either side falls back to the chain's own result.
 */
export async function answerApproval(gw, chatKeyValue, req, next) {
    let chat
    try {
      chat = gw.chats.get(chatKeyValue)
    } catch (err) {
      gw.logger?.debug?.('approval: chat lookup failed:', err?.message || err)
    }
    if (!chat?.target) return next()
    const tool = req.toolName || 'tool'
    if (chat.sessionAllowlist?.has(tool)) {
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
        const locale = gw.resolveLocale(chat.target)
        const reason = req.reason ? `\n<i>${req.reason}</i>` : ''
        let detail = ''
        if (req.input && typeof req.input === 'object') {
          try {
            const jsonStr = JSON.stringify(req.input, null, 2)
            detail = `\n<pre><code>${jsonStr.slice(0, 500)}</code></pre>`
          } catch { /* safe JSON serialization fallback */ }
        }
        const text = t('ask.confirm_title', { tool, reason: reason + detail }, locale)
        const buttons = [
          [
            { id: 'allow_once', text: t('ask.allow_once', {}, locale) },
            { id: 'allow_session', text: t('ask.allow_session', {}, locale) },
            { id: 'deny', text: t('ask.deny', {}, locale) },
          ],
        ]
        const result = await gw.messengerAsk(chat.target, { text, buttons }, 300_000)
        if (result?.buttonId === 'allow_once' || result?.buttonId === 'allow') return 'allowed-once'
        if (result?.buttonId === 'allow_session') {
          if (!chat.sessionAllowlist) chat.sessionAllowlist = new Set()
          chat.sessionAllowlist.add(tool)
          return 'allowed-once'
        }
        if (result?.buttonId === 'deny') return 'rejected'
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
