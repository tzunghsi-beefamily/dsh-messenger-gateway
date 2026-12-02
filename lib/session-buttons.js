/**
 * Tappable session list for /sessions and /attach.
 *
 * Telegram inline-keyboard callback_data is limited to 64 bytes, so a button
 * carries only a short id prefix (`sess:` + 8 chars). The callback handler
 * resolves it with `findStoredSession`, which accepts an id prefix — that keeps
 * old buttons working even after a restart clears the in-memory list.
 */

export const SESSION_TAP_PREFIX = 'sess:'

const MAX_LABEL = 44

/** Short, stable tap key for a session id: first 8 chars without the kind head. */
export function sessionTapKey(id) {
  return String(id ?? '').replace(/^(session|msgw)-/, '').slice(0, 8)
}

/** callback_data for one session, guaranteed inside Telegram's limit. */
export function sessionCallbackData(id) {
  return `${SESSION_TAP_PREFIX}${sessionTapKey(id)}`
}

/** One button per session, one per row so titles stay readable. */
export function buildSessionButtonRows(list) {
  const rows = []
  for (const [i, session] of (list || []).entries()) {
    const title = String(session?.title || session?.id || '').replace(/[\r\n]+/g, ' ').trim()
    const label = `${i + 1}. ${title.length > MAX_LABEL ? `${title.slice(0, MAX_LABEL)}…` : title}`
    rows.push([{ text: label, callback_data: sessionCallbackData(session.id) }])
  }
  return rows
}

/** Inline keyboard payload for the list, or undefined when it is empty. */
export function buildSessionKeyboard(list) {
  const rows = buildSessionButtonRows(list)
  return rows.length ? { inline_keyboard: rows } : undefined
}
