/**
 * Telegram approval cards must show an explicit outcome after a button tap.
 * Previously the inline keyboard was removed but the body stayed only the
 * original "Auto review denied..." text, which looked like a second rejection.
 *
 *   node test/check-approval-feedback.mjs
 */
import assert from 'node:assert/strict'
import { handleGatewayCallback } from '../lib/gateway-callbacks.js'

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

const runTap = async (buttonId, locale = 'en') => {
  const token = 'abc123token'
  const data = `${token}:${buttonId}`
  const pending = {
    resolve: (value) => { pending.resolved = value },
    reject: () => {},
    timer: setTimeout(() => {}, 1000),
    target: { platform: 'telegram', chatId: '-100', threadId: 403 },
    callbackKeys: [data],
    isMulti: false,
    options: [],
    payload: { text: 'original card' },
    page: 0,
    pageSize: 6,
    selected: new Set(),
  }
  const gw = {
    isUserAllowed: () => true,
    callbackIndex: new Map([[data, token]]),
    pendingAsks: new Map([[token, pending]]),
    resolveLocale: () => locale,
    recordApiFailure: () => {},
    logger: { debug() {}, warn() {}, info() {} },
  }
  const seen = { answers: [], edits: [] }
  const cb = {
    platform: 'telegram', chatId: '-100', threadId: 403, userId: 7, data,
    message: { text: '⚠️ Auto review denied tool "pwsh": test reason' },
    answer: async (text) => { seen.answers.push(text) },
    editMessage: async (text, markup) => { seen.edits.push({ text, markup }) },
  }
  await handleGatewayCallback(gw, cb)
  clearTimeout(pending.timer)
  return { seen, pending, gw }
}

{
  const { seen, pending, gw } = await runTap('allow_once', 'en')
  ok('批准後 resolve allowed-once', pending.resolved?.buttonId === 'allow_once')
  ok('pending ask 已移除', gw.pendingAsks.size === 0)
  ok('原卡片文字保留並加上已批准狀態', seen.edits[0]?.text.includes('Auto review denied') && seen.edits[0]?.text.includes('Approved — continuing'))
  ok('鍵盤已移除', Array.isArray(seen.edits[0]?.markup?.inline_keyboard) && seen.edits[0].markup.inline_keyboard.length === 0)
  ok('callback toast 也顯示已批准', seen.answers[0]?.includes('Approved'))
}
{
  const { seen, pending } = await runTap('deny', 'zh')
  ok('拒絕後 resolve rejected', pending.resolved?.buttonId === 'deny')
  ok('中文訊息明確顯示已拒絕', seen.edits[0]?.text.includes('已拒绝') && !seen.edits[0]?.text.includes('已批准'))
}
{
  const { seen, pending, gw } = await runTap('allow_session', 'en')
  ok('本會話信任後 resolve allow_session', pending.resolved?.buttonId === 'allow_session' && gw.pendingAsks.size === 0)
  ok('訊息顯示本次會話已信任', seen.edits[0]?.text.includes('Approved for this session'))
}

console.log(`\n${pass} 項通過`)
assert.ok(pass > 0)
