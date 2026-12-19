# DSH Telegram Gateway（獨立 fork）維護手冊

> 專案位置：`C:\Users\DavidYeh\Documents\雜七雜八\dsh-messenger-gateway`
> GitHub：<https://github.com/tzunghsi-beefamily/dsh-messenger-gateway>
> 本專案自 2026-09-30 起獨立維護，不追蹤上游更新；需要時手動合併。
> 來源：`@goodandready/dsh-messenger-gateway`（MIT）
> 目前基底：**上游 0.4.54**（2026-12-19 合併，merge commit `753b216`）
> 執行環境：DSH `0.3.0-rc.4` / Node 24 / Windows
> 版本：`0.6.0`（fork；基底 0.4.54）

---

## 1. 這個 fork 在保留什麼客製

上游 0.4.54 已自帶：`/sessions` + `/resume`（只列此對話擁有的 messenger session）、`/project bind`（手動把 topic 綁到資料夾）、approvals 卡片／敏感度／steer、outbox、notify bridge、`sessionOwners`、React 19 client 等。fork 額外保留：

| 客製 | 位置 | 說明 |
|---|---|---|
| 工作區 → Telegram 話題鏡像 | `lib/workspace-topics.js` | 依 DSH workspace registry 建／改／關話題；`/ws list|sync|reset|probe`；`workspaceTopics.*` 設定 |
| 持久對話綁定 | `lib/workspace-store.js`（`chat-sessions.json`） | 每個 topic 記住預設 session；`/new` 才清除；重啟後接回原 session |
| 可點擊的 session 清單 | `lib/session-buttons.js` + `gateway-commands.js` + `gateway-callbacks.js` | `/sessions`、空的 `/attach` 每條 session 一顆 inline 按鈕（`sess:<8碼>`），重啟後仍可解析；先列工作區自己的 session，可 `/sessions all` |
| 接續 GUI session | `gateway-commands.js` `/attach`、`/detach`、`gateway.js` `attachToSession`/`detachToDefault` | 把 GUI 開的 session 接到這個話題；`/detach` 回預設 |
| 自訂 cwd 決策 | `gateway.js` `resolveEffectiveCwdFor` | workspaceTopics 綁定 → `/project` topic store → `agent.generalCwd`（無工作區的 General 對話有自己的資料夾）→ `agent.cwd` |
| approval 並行橋接 | `lib/approval-bridge.js` + `gateway.js` | 採上游卡片／敏感度／steer／逾時，但 Telegram 與 GUI answerer **同時**被問、先確定答案者算數、兩邊都沒答才回 `unavailable`；監聽器 `{ prepend: true }`，避免 GUI answerer 先把請求吃掉 |
| 忙碌時排隊 | `gateway.js` `queueWhileBusy`、`drainQueue` | 回合進行中再來的訊息排隊，各自一回合各自回覆（false = 上游 steer） |
| 回合完成權威訊號 | `gateway-turn.js` `collector.turnEnded` + `gateway.js` `handleHostEvent` 的 `turnEndResolve` | 以 `turn/end` 事件為準，避免 `whenIdle()` 在回合真正開始前就 resolve |
| 中文指令選單與說明 | `lib/commands.js` | Telegram 選單維持精選中文清單；`HELP_TEXT_ZH`；`HELP_TEXT` 仍由 `COMMAND_REGISTRY` 推導 |
| Relay 指令前綴 | `lib/text.js` `MESSENGER_RELAY_INSTRUCTION` | 告訴 agent 它是在本機上操作的使用者 agent，要自己用工具做事 |
| 停用自更新 | `lib/updater.js` `FORK_MODE` | `/update` 只顯示狀態 |

### 安裝方式（profile 連結，不是複製）

```
~/.dsh/profiles/<profile>/package.json
  dependencies:  "@goodandready/dsh-messenger-gateway": "link:C:/Users/DavidYeh/Documents/雜七雜八/dsh-messenger-gateway"
  dsh.profile.bundles: [..., "@goodandready/dsh-messenger-gateway"]
```

- `link:` 是 Junction，改這裡的程式碼就是改執行中的外掛。
- Node module cache 不會重載 → 改完要重啟 DSH，或在 plugin manager 重新套用。
- 設定寫在 `~/.dsh/profiles/<profile>/cordis.patch.yml`。

### 狀態檔（`~/.dsh/messenger-gateway/`）

| 檔案 | 內容 |
|---|---|
| `workspace-topics.json` | forumChatId + 工作區 ↔ 話題對照 |
| `chat-sessions.json` | `chatId:threadId → { defaultSessionId, attachedSessionId }` |
| `events.log` | session 事件軌跡（最多約 200 行；`telegram.debugEvents`） |

---

## 2. 2026-12-19：合併上游 0.4.54 的由來

- DSH 升到 **0.3.0-rc.4** 後，舊 fork 0.5.0 的 peerDependencies 只到 `^0.2.0-rc.1` → 啟動時 `incompatible-version`，整個 bundle 被跳過（Telegram 安靜地消失）。
- 上游 0.4.54 的 `engines.dsh` 為 `>=0.2.0 <0.4.0-0 || >=0.3.0-alpha.1 <0.4.0-0`，peer 也加了 0.3 範圍。
- 做法：`git fetch upstream` 後把 `upstream/main` 合併進 fork（merge base `c49f7a0` = 上游 0.4.9 快照；本地 24 個 commit、上游 48 個 snapshot commit）。13 個衝突檔逐一解：上游換掉的大檔（`index.js`、`createChat`、`handleHostEvent`、`commands.js` 的 registry）以新版為底，再把上表客製接回去。

### 解衝突時踩到／要注意的點

- **`index.js` 整支換成上游版**：組態投影搬到 `config-projection.js`（schema 驅動，`workspaceTopics`、`generalCwd`、`queueWhileBusy`、`debugEvents` 會自動出現在 publicConfig，不用再手動加），routes 搬到 `routes.js`、secrets 搬 `secret-guard.js`。fork 的 `lastConfigFingerprint` 寫法已被上游 `applyConfig` 分層套用取代，不需要。
- **`createChat` 換成上游版**：resume 走 `agents.resume`，新 session 用 `registerSessionInWorkspace(ctx, id, cwd)`；fork 的 `boundCwd`、`generalCwd` 改在 `resolveEffectiveCwdFor` 裡決策。
- **`/sessions` 有兩個**：fork 版的放在前面（列出工作區所有 session、含 GUI、有按鈕），上游的 `/sessions` + `/resume` 留在後面（只列 messenger 自己的）；`/new` 要加 `gw.chatSessions.remove(...)`。
- **approval**：上游新版 `answerApproval` 有敏感度、steer、逾時；fork 把它抽到 `approval-bridge.js`，加上並行競速。`gateway-turn.js` 只 re-export（`formatApprovalCard`、`isSafeReadOnlyTool` 也搬過去）。兩處 `approval/request` 註冊都要 `{ prepend: true }`。
- ** `collector.turnEnded`／`turnEndResolve`**：合併後我們的 `runGatewayTurn` 等這個 promise，但上游 `handleHostEvent` 不會 resolve 它 → 一定要在 `turn/end` 分支加 `collector.turnEndResolve?.(collector.reason)`，否則只有 idle/timeout 會讓回合結束。
- **`text.js`**：保留 fork 的 relay instruction，同時保留上游 `truncateSafe`。
- **`telegram-format.js`**：保留「自有 HTML 直接送」；plain 模式採上游 `stripSafeTags`、Markdown 管線保留安全標籤（測試已同步改）。
- **`commands.js`**：上游改成 `COMMAND_REGISTRY` 單一來源推導 `HELP_TEXT`；fork 保留精選中文 `DEFAULT_TELEGRAM_COMMANDS`、`HELP_TEXT_ZH`，並把 `attach`、`detach`、`ws` 加進 registry。

---

## 3. 測試與驗證

```powershell
cd C:\Users\DavidYeh\Documents\雜七雜八\dsh-messenger-gateway
npm test          # 5 組 node check 腳本
```

- `test/check-workspace-topics.mjs`、`check-session-binding.mjs`、`check-session-buttons.mjs`、`check-approval-bridge.mjs`、`check-telegram-format.mjs` 全過。
- 0.3.0-rc.4 實機：`plugin_manager set_bundle` 重新套用後 plugin 已載入——`messenger_ask` 工具出現在工具清單、`events.log` 有即時事件、`workspace-topics.json` 被更新。**沒有**重啟整個 DSH 行程就生效。
- 尚未在 0.3.0-rc.4 上逐一走過的操作（未來遇到要留意）：`/ws sync` 建立話題、`/attach` 接 GUI session 後送訊息、approval 按鈕回覆、queueWhileBusy 排隊回覆。
