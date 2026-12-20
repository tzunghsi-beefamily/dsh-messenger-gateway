/**
 * Offline checks for adopting live gateway chats after a hot reload.
 *
 * A GUI session reused by the gateway keeps running under the host when the
 * old Gateway instance stops. The replacement instance must rebuild its chat
 * and approval hook from session-owners, otherwise later approval requests in
 * that same turn reach only the desktop and never show up in Telegram.
 *
 *   node test/check-live-recovery.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { answerApproval } from '../lib/approval-bridge.js'
import { recoverLiveChats, targetFromOwnerKey } from '../lib/live-recovery.js'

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

/* owner key parsing ------------------------------------------------------- */
const KEY = 'telegram:-1002218784215:403:u:802006373'
const SESSION = 'session-770033af-d1f6-4b27-9a6f-3132c38f79ae'
const parsed = targetFromOwnerKey(KEY)
ok('group owner key 還原 platform/chatId/threadId', parsed?.platform === 'telegram' && parsed?.chatId === '-1002218784215' && parsed?.threadId === 403)
ok('私聊 owner key（無使用者後綴）可還原', targetFromOwnerKey('telegram:12345:0')?.threadId === 0)
ok('格式錯誤的 owner key 不還原', targetFromOwnerKey('broken') === undefined && targetFromOwnerKey('telegram:abc:-1') === undefined)

/* 只有還活著且正在跑的 owner 會被接管 ----------------------------------- */
const liveAgent = {
  id: SESSION,
  session: { id: SESSION },
  status: 'running',
  ctx: { on() {} },
}
const liveAgents = new Map([
  [SESSION, liveAgent],
  ['msgw-idle', { id: 'msgw-idle', session: { id: 'msgw-idle' }, status: 'idle', ctx: { on() {} } }],
])
const hookCalls = []
const logLines = []
const gw = {
  config: { telegram: { approvalsEnabled: true, approvalsSensitivity: 'mutations' } },
  chats: new Map(),
  turnOrigin: new Map(),
  sessionToChat: new Map(),
  sessionToThread: new Map(),
  threadToSession: new Map(),
  hookedSessions: new Set(),
  ctx: { get: (name) => (name === 'agents' ? { get: (id) => liveAgents.get(id) } : undefined) },
  sessionOwners: {
    all: () => ({
      [SESSION]: KEY,
      'msgw-idle': 'telegram:-1002218784215:405:u:802006373',
      'session-gone': 'telegram:-1002218784215:406:u:802006373',
      'session-malformed': 'broken',
    }),
  },
  logger: { debug() {}, warn() {}, info() {} },
  tg: () => ({ approvalsEnabled: true }),
  resolveLocale: () => 'zh',
  logSessionEvent: (type) => logLines.push(type),
  hookResumedAgent: (agent, key, provider, model) => hookCalls.push({ agent, key, provider, model }),
  async messengerAsk() { asked = true; return { buttonId: 'allow_once' } },
}
let asked = false

const recovered = recoverLiveChats(gw)
ok('只接管一個 running 的 live owner', recovered.length === 1 && recovered[0].sessionId === SESSION && recovered[0].key === KEY)
const chat = gw.chats.get(KEY)
ok('重建的 chat 指向正確 Telegram 話題', chat?.target?.platform === 'telegram' && chat?.target?.chatId === '-1002218784215' && chat?.target?.threadId === 403)
ok('重建的 chat 標記為進行中且可回收', chat?.turnActive === true && chat?.recovered === true && chat?.agent === liveAgent)
ok('session map 也一起還原', gw.sessionToChat.get(SESSION) === KEY && gw.sessionToThread.get(SESSION)?.threadId === 403 && gw.threadToSession.get('-1002218784215:403') === SESSION)
ok('重載接管的進行中回合標記為 Telegram 來源', gw.turnOrigin.get(SESSION) === 'telegram')
ok('新 instance 重新掛上 approval hook', hookCalls.length === 1 && hookCalls[0].agent === liveAgent && hookCalls[0].key === KEY)
ok('恢復模型選擇不被重建覆蓋（不傳 provider/model）', hookCalls[0].provider === undefined && hookCalls[0].model === undefined)
ok('events.log 可看到 recover.live', logLines.includes(`recover.live(${SESSION})`))
ok('idle / 已消失 / 格式錯誤的 owner 不接管', !gw.chats.has('telegram:-1002218784215:405:u:802006373') && !gw.chats.has('telegram:-1002218784215:406:u:802006373') && !gw.chats.has('broken'))

/* 重啟後的 approval 確實會再問 Telegram，而不是只走 GUI ------------------ */
const never = () => new Promise(() => {})
const outcome = await answerApproval(gw, KEY, { toolName: 'ExitPlanMode', reason: 'test', agent: liveAgent }, never)
ok('接管後 Telegram 會收到 approval 卡片並可用 allow_once 決定', asked && outcome === 'allowed-once')

/* 已經在 chats 裡的 session 不重複接管 ----------------------------------- */
const again = recoverLiveChats(gw)
ok('已接管的 chat 不會重複掛 hook', again.length === 0 && hookCalls.length === 1)

/* 原始碼 guard：start() 必須呼叫 recovery，turn/end 要釋放恢復的 chat ---- */
const gatewaySource = readFileSync(new URL('../lib/gateway.js', import.meta.url), 'utf8')
ok('Gateway.start() 呼叫 recoverLiveChats(this)', /async start\(\)[\s\S]{0,900}recoverLiveChats\(this\)/.test(gatewaySource))
ok('turn/end 會呼叫 finishRecoveredTurn(session)', /if \(event\.type === 'turn\/end'\) \{[\s\S]{0,220}this\.finishRecoveredTurn\(session\)/.test(gatewaySource))

console.log(`\n${pass} 項通過`)
assert.ok(pass > 0)
