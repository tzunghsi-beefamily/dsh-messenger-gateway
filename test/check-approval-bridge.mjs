/**
 * Offline checks for the approval bridge.
 *
 * The points that matter when a GUI session is driven from Telegram:
 *   - the phone is asked even though a GUI answerer exists (prepend)
 *   - Telegram answers first and the GUI answerer (next) is NOT invoked, so no
 *     second desktop dialog is left waiting after the phone already decided
 *   - the GUI remains a fallback when Telegram cannot send / times out
 *   - nobody answering falls back to 'unavailable' instead of hanging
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
  turnOrigin: new Map([['session-test', 'telegram']]),
  resolveLocale: () => 'zh',
  logger: { debug() {}, warn() {}, info() {} },
  messengerAsk: ask ?? (async () => ({ buttonId: 'allow_once' })),
})

const req = { toolName: 'Bash', reason: 'write outside the workspace', agent: { session: { id: 'session-test' } } }
const never = () => new Promise(() => {})

/* 手機可以回答，GUI answerer 完全不被呼叫 ---------------------------------- */
{
  const gw = makeGw()
  let guiAsked = false
  const outcome = await answerApproval(gw, '-100:7', req, async () => { guiAsked = true; return 'rejected' })
  ok('Telegram「允許一次」→ allowed-once', outcome === 'allowed-once')
  ok('Telegram 先回答後不呼叫 GUI answerer（桌面視窗不會出現）', !guiAsked)
}
{
  const gw = makeGw({ ask: async () => ({ buttonId: 'deny' }) })
  let guiAsked = false
  const outcome = await answerApproval(gw, '-100:7', req, async () => { guiAsked = true; return 'allowed-once' })
  ok('Telegram「拒絕」→ rejected', outcome === 'rejected' && !guiAsked)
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
{
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const gw = makeGw({ ask: () => pending })
  let guiAsked = false
  const deciding = answerApproval(gw, '-100:7', req, async () => { guiAsked = true; return 'allowed-once' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  ok('等待 Telegram 卡片期間不會先開啟 GUI 視窗', !guiAsked)
  release({ buttonId: 'allow_once' })
  ok('Telegram 之後回答仍以 Telegram 為準', (await deciding) === 'allowed-once' && !guiAsked)
}
{
  let release
  const pending = new Promise((resolve, reject) => { release = reject })
  const gw = makeGw({ ask: () => pending })
  let guiAsked = false
  const deciding = answerApproval(gw, '-100:7', req, async () => { guiAsked = true; return 'allowed-once' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  gw.stopped = true // plugin hot reload/disable stops the old instance
  release(new Error('gateway stopped'))
  const outcome = await deciding
  ok('審批途中 Gateway 被停用 → cancelled，不再 fallback 桌面', outcome === 'cancelled' && !guiAsked)
}

/* 手機送不到 / 逾時 → 才交給 GUI answerer ---------------------------------- */
{
  const gw = makeGw({ ask: async () => { throw new Error('messenger.ask timed out') } })
  let guiAsked = false
  const outcome = await answerApproval(gw, '-100:7', req, async () => { guiAsked = true; return 'allowed-once' })
  ok('Telegram 逾時 → 才交給 GUI，GUI 可允許', guiAsked && outcome === 'allowed-once')
}
{
  const gw = makeGw({ ask: async () => { throw new Error('telegram send failed') } })
  const outcome = await answerApproval(gw, '-100:7', req, async () => 'rejected')
  ok('Telegram 無法送達 → GUI 的拒絕有效', outcome === 'rejected')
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

/* 依本回合來源路由: GUI 發起的回合只走桌面，不發 Telegram 卡片 ------------ */
{
  let telegramAsked = false
  const gw = makeGw({ ask: async () => { telegramAsked = true; return { buttonId: 'allow_once' } } })
  gw.turnOrigin.set('session-test', 'gui')
  let guiAsked = false
  const outcome = await answerApproval(gw, '-100:7', req, async () => { guiAsked = true; return 'rejected' })
  ok('GUI 來源的回合 → 只問桌面、不問 Telegram', guiAsked && !telegramAsked && outcome === 'rejected')
}
{
  let telegramAsked = false
  const gw = makeGw({ ask: async () => { telegramAsked = true; return { buttonId: 'allow_once' } } })
  gw.turnOrigin.clear()
  let guiAsked = false
  await answerApproval(gw, '-100:7', req, async () => { guiAsked = true; return 'allowed-once' })
  ok('沒有 Telegram 來源標記(例如直接從 GUI 開同一 session) → 走桌面', guiAsked && !telegramAsked)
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
const gatewayTurnSource = readFileSync(new URL('../lib/gateway-turn.js', import.meta.url), 'utf8')
const approvalRegistrations = gatewaySource.match(/agentCtx\.on\('approval\/request'[^\n]*/g) || []
ok('approval/request 監聽器有兩處(新建 + 接管)', approvalRegistrations.length === 2)
ok('兩處都以 prepend 註冊', approvalRegistrations.every((line) => line.includes('prepend: true')))
ok('Telegram 驅動回合會標記 turnOrigin=telegram', /gw\.turnOrigin\?\.set\(sessionId, 'telegram'\)/.test(gatewayTurnSource))
ok('turn/end 會清除 turnOrigin', /this\.turnOrigin\.delete\(String\(session\?\.id \?\? ''\)\)/.test(gatewaySource))

console.log(`\n${pass} 項通過`)
assert.ok(pass > 0)
