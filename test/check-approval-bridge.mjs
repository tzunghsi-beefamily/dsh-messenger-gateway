/**
 * Offline checks for the approval bridge.
 *
 * The points that matter when a GUI session is driven from Telegram:
 *   - the phone is asked even though a GUI answerer exists (both run in parallel)
 *   - the first definitive answer wins, from either surface
 *   - nobody answering falls back to the chain result instead of hanging
 *   - the listener is registered with prepend so the GUI chain cannot swallow
 *     the request before Telegram is asked
 *
 *   node test/check-approval-bridge.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { answerApproval } from '../lib/approval-bridge.js'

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

const makeGw = ({ ask } = {}) => ({
  chats: new Map([['-100:7', { target: { platform: 'telegram', chatId: '-100', threadId: 7 }, sessionAllowlist: new Set() }]]),
  resolveLocale: () => 'zh',
  logger: { debug() {}, warn() {}, info() {} },
  messengerAsk: ask ?? (async () => ({ buttonId: 'allow_once' })),
})

const req = { toolName: 'Bash', reason: 'write outside the workspace' }
const never = () => new Promise(() => {})

/* 手機可以回答 -------------------------------------------------------------- */
{
  const gw = makeGw()
  const outcome = await answerApproval(gw, '-100:7', req, never)
  ok('Telegram「允許一次」→ allowed-once', outcome === 'allowed-once')
}
{
  const gw = makeGw({ ask: async () => ({ buttonId: 'deny' }) })
  const outcome = await answerApproval(gw, '-100:7', req, never)
  ok('Telegram「拒絕」→ rejected', outcome === 'rejected')
}
{
  const gw = makeGw({ ask: async () => ({ buttonId: 'allow_session' }) })
  const outcome = await answerApproval(gw, '-100:7', req, never)
  ok('Telegram「本次會話允許」→ allowed-once', outcome === 'allowed-once')
  ok('「本次會話允許」寫進 session allowlist', gw.chats.get('-100:7').sessionAllowlist.has('Bash'))
}
{
  const gw = makeGw({ ask: async () => ({ buttonId: 'allow_session' }) })
  await answerApproval(gw, '-100:7', req, never)
  let askedAgain = false
  const outcome = await answerApproval(gw, '-100:7', req, async () => { askedAgain = true })
  ok('已在 allowlist 的工具不再詢問', outcome === 'allowed-once' && !askedAgain)
}

/* GUI 先回答, 手機那顆不再決定 --------------------------------------------- */
{
  const gw = makeGw({ ask: never })
  const outcome = await answerApproval(gw, '-100:7', req, async () => 'rejected')
  ok('GUI 先拒絕 → rejected(手機仍被詢問)', outcome === 'rejected')
}

/* 手機沒回應 → 交給其他回答者 ---------------------------------------------- */
{
  const gw = makeGw({ ask: async () => { throw new Error('messenger.ask timed out') } })
  const outcome = await answerApproval(gw, '-100:7', req, async () => 'allowed-once')
  ok('Telegram 逾時 → 採用 GUI 的答案', outcome === 'allowed-once')
}
{
  const gw = makeGw({ ask: async () => { throw new Error('messenger.ask timed out') } })
  const outcome = await answerApproval(gw, '-100:7', req, async () => 'unavailable')
  ok('兩邊都沒答案 → unavailable(不掛住回合)', outcome === 'unavailable')
}
{
  const gw = makeGw({ ask: async () => { throw new Error('no adapter') } })
  const outcome = await answerApproval(gw, '-100:7', req, async () => { throw new Error('chain broke') })
  ok('兩邊都出錯 → unavailable', outcome === 'unavailable')
}

/* 沒有 chat / 沒有 target → 直接往下傳 ------------------------------------- */
{
  const gw = makeGw()
  let delegated = false
  const outcome = await answerApproval(gw, '-100:404', req, async () => { delegated = true; return 'allowed-once' })
  ok('沒有 chat 時走原本的鏈', delegated && outcome === 'allowed-once')
}
{
  const gw = makeGw()
  gw.chats.set('-100:7', { sessionAllowlist: new Set() })
  let delegated = false
  await answerApproval(gw, '-100:7', req, async () => { delegated = true; return 'allowed-once' })
  ok('chat 沒有 target 時走原本的鏈', delegated)
}

/* 排序保證: 監聽器要以 prepend 註冊, 否則 GUI 會先吃掉請求 ----------------- */
const gatewaySource = readFileSync(new URL('../lib/gateway.js', import.meta.url), 'utf8')
const approvalRegistrations = gatewaySource.match(/agentCtx\.on\('approval\/request'[^\n]*/g) || []
ok('approval/request 監聽器有兩處(新建 + 接管)', approvalRegistrations.length === 2)
ok('兩處都以 prepend 註冊', approvalRegistrations.every((line) => line.includes('prepend: true')))

console.log(`\n${pass} 項通過`)
assert.ok(pass > 0)
