/**
 * Offline checks for the tappable /sessions keyboard.
 *
 * A button must stay inside Telegram's 64-byte callback_data limit, must keep a
 * resolvable id prefix (findStoredSession accepts id prefixes), and must not let
 * a long title blow up the button label.
 *
 *   node test/check-session-buttons.mjs
 */
import assert from 'node:assert/strict'
import { SESSION_TAP_PREFIX, buildSessionButtonRows, buildSessionKeyboard, sessionCallbackData, sessionTapKey } from '../lib/session-buttons.js'
import { findStoredSession } from '../lib/session-index.js'

let pass = 0
const ok = (label, condition) => {
  if (condition) {
    pass += 1
    console.log(`  ✅ ${label}`)
  } else {
    console.error(`  ❌ ${label}`)
    process.exitCode = 1
  }
}

const GUI_ID = 'session-3f1453cb-edfe-444c-82ff-35fdea35f76a'
const TG_ID = 'msgw-6d972543-1b2e-4019-b745-bc0a8622aa46'

/* tap keys ---------------------------------------------------------------- */
ok('GUI session 的 tap key 去掉 session- 頭', sessionTapKey(GUI_ID) === '3f1453cb')
ok('Telegram session 的 tap key 去掉 msgw- 頭', sessionTapKey(TG_ID) === '6d972543')
ok('短 id 原樣保留', sessionTapKey('abc123') === 'abc123')
ok('空值不拋錯', sessionTapKey(undefined) === '')

/* callback_data 限制 ------------------------------------------------------ */
const data = sessionCallbackData(GUI_ID)
ok('callback_data 帶 sess: 前綴', data === `${SESSION_TAP_PREFIX}3f1453cb`)
ok('callback_data 在 64 bytes 內', Buffer.byteLength(data) <= 64)
ok('callback_data 可還原 id 前綴', GUI_ID.startsWith(`session-${data.slice(SESSION_TAP_PREFIX.length)}`))

/* 按鈕列 ------------------------------------------------------------------ */
const list = [
  { id: GUI_ID, title: 'EFT-ADMIN 每日流程' },
  { id: TG_ID, title: '雜七雜八' },
]
const rows = buildSessionButtonRows(list)
ok('每個 session 一列', rows.length === 2 && rows.every((row) => row.length === 1))
ok('列有編號', rows[0][0].text === '1. EFT-ADMIN 每日流程')
ok('callback_data 沿用 tap key', rows[1][0].callback_data === sessionCallbackData(TG_ID))
ok('鍵盤包成 inline_keyboard', buildSessionKeyboard(list)?.inline_keyboard?.length === 2)
ok('空清單不產生鍵盤', buildSessionKeyboard([]) === undefined)
ok('沒有 list 也不拋錯', buildSessionKeyboard() === undefined)

/* 長標題與換行 ------------------------------------------------------------ */
const longTitle = 'A'.repeat(80) + '\n第二行'
const [longRow] = buildSessionButtonRows([{ id: GUI_ID, title: longTitle }])
ok('長標題截斷並加省略號', longRow[0].text.endsWith('…') && longRow[0].text.length < 60)
ok('標題換行被壓成空白', !longRow[0].text.includes('\n'))
const untitled = buildSessionButtonRows([{ id: GUI_ID, title: '' }])
ok('沒有標題時用 id 當標籤', untitled[0][0].text.includes('session-3f1453cb'))

/* 舊按鈕在重啟後仍可解析: 用磁碟上的真實 session 索引驗證前綴查詢 ---------- */
const real = findStoredSession(sessionTapKey(GUI_ID), { includeSubagents: true })
ok('GUI 的 8 字前綴可被 findStoredSession 解析或該 session 已不存在', real === undefined || String(real.id).includes(sessionTapKey(GUI_ID)))
const realTg = findStoredSession(sessionTapKey(TG_ID), { includeSubagents: true })
ok('Telegram session 的 8 字前綴可被 findStoredSession 解析或該 session 已不存在', realTg === undefined || realTg.id === TG_ID)

/* /sessions 指令本身要回傳帶鍵盤的 payload -------------------------------- */
const { handleGatewayCommand } = await import('../lib/gateway-commands.js')
const replies = []
const stub = {
  config: { agent: {}, defaultLocale: 'zh' },
  dshHome: undefined,
  chatSessionList: new Map(),
  chatLocales: new Map(),
  resolveLocale: () => 'zh',
  workspaceTopics: { cwdForChat: () => undefined },
  logger: { debug() {}, warn() {}, info() {} },
}
const input = {
  platform: 'telegram',
  chatId: '-100123',
  threadId: 42,
  userId: 7,
  reply: async (payload) => { replies.push(payload) },
}
await handleGatewayCommand(stub, '-100123:42', '/sessions', input)
const first = replies[0]
const hasKeyboard = Boolean(first && typeof first === 'object' && first.replyMarkup)
const sessionsOnDisk = buildSessionButtonRows(real ? [real] : []).length
ok('/sessions 有 session 時回傳 inline keyboard', sessionsOnDisk === 0 ? first !== undefined : hasKeyboard)
if (hasKeyboard) {
  ok('/sessions 的每顆按鈕都是 sess: 開頭', first.replyMarkup.inline_keyboard.flat().every((b) => b.callback_data.startsWith(SESSION_TAP_PREFIX)))
}

console.log(`\n${pass} 項通過`)
assert.ok(pass > 0)
