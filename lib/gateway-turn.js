import { readFile } from 'node:fs/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ensureContentArray } from './content-guard.js'
import { getPersona } from './personas.js'
import { MESSENGER_RELAY_INSTRUCTION, splitText } from './text.js'
import { formatInboundDocument, documentOnlyHint, parseDocument } from './documents.js'
import { t } from './locales/index.js'
import { processDiagramsAndTablesAsync } from './artifacts.js'
import { prepareTtsText, toTelegramVoiceFile } from './tts.js'
import { shouldSpeakReply } from './voice-prefs.js'
import { speakText, transcribeVoice } from './integrations.js'
import { attachInboundPhoto, photoOnlyHint } from './photos.js'
import { buildOutboundFiles, stripImageUrls } from './outbound.js'
import {
  buildStreamPreview, formatProgressLine, createEditScheduler, startTypingHeartbeat, formatReasoningFinal
} from './stream.js'
import { escapeHtml } from './telegram-format.js'
import { formatCostFooter, normalizeUsage, extractSessionStats, calculateEstimatedCostUsd, checkBudgetThreshold } from './cost-tracker.js'
import { recallUserMemories, recordTurnMemory } from './memory-brain.js'

const PLUGIN = 'dsh-messenger-gateway'

export function whenIdleWithTimeout(agent, timeoutMs, signal) {
  const idle = agent.whenIdle()
  if (!timeoutMs || timeoutMs <= 0) return idle
  // Full cleanup (#220): on ANY resolution path (idle win, timeout, abort) the
  // timer is cleared and the abort listener removed — no leaks accumulate
  // across long-lived chats.
  let timer = null
  let onAbort = null
  const cleanup = () => {
    if (timer) { clearTimeout(timer); timer = null }
    if (signal && onAbort) { signal.removeEventListener('abort', onAbort); onAbort = null }
  }
  return Promise.race([
    idle.finally(cleanup),
    new Promise((_, reject) => {
      timer = setTimeout(() => { cleanup(); reject(new Error('turn timeout (' + timeoutMs + 'ms)')) }, timeoutMs)
      timer.unref?.()
      if (signal) {
        onAbort = () => { cleanup(); reject(new DOMException('Aborted', 'AbortError')) }
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }),
  ])
}

export { answerApproval, formatApprovalCard, isSafeReadOnlyTool } from './approval-bridge.js'

export async function buildUserContent(gw, input, signal) {
    const { text, attachments = [], replyText, steer, personaOverride, userId } = input
    const parts = []
    if (text?.trim()) parts.push(text.trim())
    const relayInstruction = String(gw.config.agent?.instructionPrefix || MESSENGER_RELAY_INSTRUCTION)
    if (relayInstruction) parts.push(`[${relayInstruction}]`)
    if (gw.config?.memory?.enabled !== false && gw.config?.memory?.autoInject !== false && userId) {
      try {
        const recalled = await recallUserMemories({
          config: gw.config.memory,
          userId,
          query: text || replyText || '',
          budget: gw.config.memory?.budget,
          signal,
        })
        if (recalled) parts.push(recalled)
      } catch (memErr) {
        gw.ctx?.logger?.debug?.(`[memory-brain] recall error: ${memErr?.message || memErr}`)
      }
    }
    const activePersonaId = personaOverride || gw.personas.getPersonaForChat(input.chatId, input.threadId)
    const activePersona = getPersona(activePersonaId)
    if (activePersona?.instruction) {
      parts.push(`[Persona: ${activePersona.name} (${activePersona.icon})]\n${activePersona.instruction}`)
    }
    if (steer) parts.push('[Steer / addition to current turn: combine with previous instruction, do not restart from scratch]')
    if (replyText?.trim()) parts.push(`[Replying to message: ${replyText.trim()}]`)
    const blocks = []
    for (const att of attachments) {
      if (att.kind === 'photo' || (att.kind === 'sticker' && att.mime?.startsWith('image/'))) {
        try {
          const { ref } = await attachInboundPhoto(gw.ctx, att, {
            signal,
            maxBytes: Number(gw.config.media?.maxImageBytes) || 20 * 1024 * 1024,
          })
          blocks.push({ type: 'image', attachment: ref })
          if (att.kind === 'sticker' && att.emoji) parts.push(`[Sticker ${att.emoji}]`)
        } catch (err) {
          if (signal?.aborted) throw err
          const msg = err instanceof Error ? err.message : String(err)
          parts.push(`[Failed to attach image: ${msg}]`)
        }
      } else if (att.kind === 'voice' || att.kind === 'audio') {
        try {
          const bytes = new Uint8Array(await readFile(att.path))
          const transcript = await transcribeVoice(gw.baseUrl(), bytes, att.mime || 'audio/ogg', 'message', signal)
          parts.push(transcript ? `[Voice message transcript: ${transcript}]` : '[Voice message (unrecognized)]')
        } catch (err) {
          if (signal?.aborted) throw err
          const msg = err instanceof Error ? err.message : String(err)
          gw.ctx.logger?.warn?.(`voice: ${msg}`)
          parts.push(`[Voice message (dsh-voice unavailable: ${msg})]`)
        }
      } else if (att.kind === 'document' || att.kind === 'video' || att.kind === 'animation' || att.kind === 'sticker') {
        let parsed = null
        if (att.kind === 'document' && att.path) {
          try {
            const maxDocBytes = Number(gw.config.media?.maxTextInjectBytes) || 100 * 1024
            parsed = await parseDocument(att.path, { maxBytes: maxDocBytes })
          } catch (err) {
            gw.logger?.debug?.('parseDocument fallback:', err?.message || err)
          }
        }
        parts.push(formatInboundDocument(att, parsed))
      } else {
        parts.push(`[File: ${att.path}${att.name ? ` (${att.name})` : ''}]`)
      }
    }
    const photoHint = photoOnlyHint(attachments, text)
    if (photoHint) parts.push(photoHint)
    const docHint = documentOnlyHint(attachments, text)
    if (docHint) parts.push(docHint)
    const textBlock = parts.filter(Boolean).join('\n\n')
    if (textBlock) blocks.unshift({ type: 'text', text: textBlock })
    if (!blocks.length) blocks.push({ type: 'text', text: '(empty message)' })
    return blocks
  }


const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Fallback for when no live session event reached the collector: read the newest
 * assistant text straight off the session record. Keeps the reply working even
 * if the host stops publishing `session/event` to this plugin.
 */
function lastAssistantText(session) {
  const messages = Array.isArray(session?.messages) ? session.messages : []
  for (let i = messages.length - 1; i >= 0; i--) {
    const entry = messages[i]
    const holder = entry?.message ?? entry
    const role = holder?.role ?? entry?.role
    if (role !== 'assistant') continue
    const parts = holder?.content
    if (typeof parts === 'string' && parts.trim()) return parts
    if (Array.isArray(parts)) {
      const text = parts
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('')
      if (text.trim()) return text
    }
  }
  return ''
}

export async function runGatewayTurn(gw, chat, input, signal) {
    const { reply, typing, startStream, startProgress, react, inboundWasVoice, userId } = input
    const turnStartTime = Date.now()
    chat.turnActive = true
    // Ownership token (#211): the dispatch site stores the AbortController on
    // chat.turnOwner; the finally block below clears chat state only when this
    // turn still owns it, so a stale turn never strips a newer turn's abort.
    const turnOwner = chat.turnOwner
    const sessionId = String(chat.agent.session.id)
    const tg = gw.tg()
    const streaming = tg.streaming === true && typeof startStream === 'function'
    const progressEnabled = tg.progressEnabled !== false
    const collector = { lastText: '', streamText: '', reasoningText: '', toolName: '', images: [], reason: undefined, onStream: undefined }
    // Fork: `turn/end` (resolved by the session/event listener in gateway.js)
    // is the authoritative "the turn really finished" signal. agent.whenIdle()
    // alone can resolve before a freshly queued turn has even started.
    collector.turnEnded = new Promise((resolve) => { collector.turnEndResolve = resolve })
    gw.pending.set(sessionId, collector)
    // Origin for approval routing. Cleared by Gateway.handleHostEvent on turn/end.
    gw.turnOrigin?.set(sessionId, 'telegram')
    // Record the key used for this turn so the event log can be compared against
    // the session ids the host publishes.
    gw.logSessionEvent?.('pending.set', chat.agent.session)
    let stopTyping = () => {}
    let stream = null
    let scheduler = null
    let progress = null
    try {
      if (signal.aborted) return
      if (typeof react === 'function' && tg.reactionsEnabled !== false) {
        react('👀').catch?.((e) => { gw.logger?.debug?.('react error:', e?.message || e) })
      }
      if (typeof typing === 'function') stopTyping = startTypingHeartbeat(typing, 4000, gw.logger)
      if (streaming) {
        try {
          stream = await startStream()
          const turnStartTime = Date.now()
          scheduler = createEditScheduler((text) => stream.edit(text, { parseMode: 'HTML' }), Number(tg.streamEditIntervalMs) || 1200, 250, gw.logger)
          collector.onStream = (text, toolName, reasoningText) => {
            if (text || reasoningText) stopTyping()
            if (!progressEnabled && !text && !reasoningText) return
            const preview = buildStreamPreview(text, progressEnabled ? toolName : '', 3500, {
              reasoningText,
              startTime: turnStartTime,
              showReasoning: tg.showReasoning !== false,
              thoughtCollapse: tg.thoughtCollapse !== false,
              locale: gw.resolveLocale(input),
            })
            scheduler.push(preview)
          }
          if (progressEnabled) {
            scheduler.push(buildStreamPreview('', '', 3500, {
              startTime: turnStartTime,
              showReasoning: tg.showReasoning !== false,
              thoughtCollapse: tg.thoughtCollapse !== false,
              locale: gw.resolveLocale(input),
            }))
          }
        } catch (e) {
          gw.ctx.logger?.warn?.(`stream start: ${e.message}`)
          stream = null
        }
      } else if (progressEnabled && typeof startProgress === 'function') {
        try {
          progress = await startProgress()
          const editProgress = createEditScheduler((text) => progress.edit(text), 800, 250, gw.logger)
          collector.onStream = (_text, toolName) => {
            editProgress.push(formatProgressLine(toolName))
          }
        } catch (e) {
          gw.ctx.logger?.warn?.(`progress start: ${e.message}`)
          progress = null
        }
      }


      const content = await gw.buildUserContent(input, signal)
      chat.agent.followup(createUserMessage(/** @type {any} */ ({
        content: ensureContentArray(content),
        source: { kind: 'user', plugin: PLUGIN, form: 'relay', origin: 'telegram' },
      })))
      const turnTimeoutMs = Number(gw.config.agent?.turnTimeoutMs) || 600_000
      // Wait for the authoritative `turn/end` event first; fall back to the
      // agent's idle signal plus a short grace period, and if nothing was
      // collected yet give the turn a bounded extra window. Without this the
      // plugin could answer "(no response)" while the turn was still running.
      const idle = whenIdleWithTimeout(chat.agent, turnTimeoutMs, signal)
      await Promise.race([
        collector.turnEnded,
        idle.then(() => sleep(1500)),
        sleep(turnTimeoutMs),
      ])
      if (!collector.lastText && !collector.streamText) {
        await Promise.race([collector.turnEnded, sleep(10_000)])
      }
      if (signal.aborted) {
        // Stale edits must not overwrite the stopped message (#216)
        scheduler?.cancel()
        if (progress) try { await progress.remove() } catch (err) { gw.logger?.debug?.('progress.remove failed on abort:', err?.message || err) }
        if (typeof react === 'function') react('').catch?.((e) => { gw.logger?.debug?.('react clear error:', e?.message || e) })
        const stoppedMsg = t('msg.turn_stopped', {}, gw.resolveLocale(input))
        if (stream) try { await stream.finalize(stoppedMsg) } catch (err) { gw.recordApiFailure('stream.finalize.stopped', err) }
        else return reply(stoppedMsg)
        return
      }
      const sessions = gw.ctx.get?.('sessions') || gw.ctx.sessions
      await sessions?.flush?.(chat.agent.session)
      // Retry the workspace attachment now that the session header is on disk,
      // so the Web GUI groups this Telegram conversation under its project.
      const boundCwd = gw.workspaceTopics?.cwdForChat(input)
      if (boundCwd) await gw.attachSessionToWorkspace?.(chat.agent.session.id, boundCwd)
      if (progress) try { await progress.remove() } catch (err) { gw.logger?.debug?.('progress.remove failed after turn:', err?.message || err) }
      progress = null
      if (typeof react === 'function') react('').catch?.((e) => { gw.logger?.debug?.('react clear error:', e?.message || e) })
      const rawText = stripImageUrls(collector.lastText || collector.streamText)
      const rawAnswer = formatReasoningFinal(rawText, collector.reasoningText, {
        showReasoning: tg.showReasoning !== false,
        thoughtCollapse: tg.thoughtCollapse !== false,
        locale: gw.resolveLocale(input),
      })
      const processed = await processDiagramsAndTablesAsync(rawAnswer, {
        artifactPreviews: gw.tg().artifactPreviews !== false,
        artifactStore: gw.artifactStore,
        chatId: input.chatId,
        webAppUrl: gw.resolveWebAppUrl?.() || '',
      })
      let answer = processed.text
      if (collector.reason?.kind === 'error') {
        const err = collector.reason.error
        const msg = t('msg.agent_error', { code: err?.code || 'error', message: err?.message || 'unknown' }, gw.resolveLocale(input))
        gw.sendAlert('error', {
          code: err?.code || 'AGENT_ERROR',
          message: err?.message || 'unknown',
          sessionId,
          chatId: input.chatId,
          threadId: input.threadId,
        }).catch((e) => { gw.recordApiFailure('agent_error.sendAlert', e) })
        if (stream) { await scheduler?.flush(); await stream.finalize(msg) }
        else await reply(msg)
        return
      }
      const files = await buildOutboundFiles(gw.ctx, gw.baseUrl(), collector, { signal, logger: gw.ctx.logger })
      const allFiles = [...files, ...(processed.files || [])]
      if (!answer && !allFiles.length) {
        const noResp = t('msg.no_response', {}, gw.resolveLocale(input))
        if (stream) { await scheduler?.flush(); await stream.finalize(noResp) }
        else await reply(noResp)
        return
      }
      if (collector.usage) {
        chat.lastTurnUsage = collector.usage
        if (!chat.turnStats) chat.turnStats = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, turnsCount: 0 }
        chat.turnStats.turnsCount++
        const norm = normalizeUsage(collector.usage)
        chat.turnStats.inputTokens += norm.inputTokens
        chat.turnStats.outputTokens += norm.outputTokens
        chat.turnStats.cacheReadTokens += norm.cacheReadTokens
      }
      if (tg.costFooter && answer) {
        const footer = formatCostFooter({
          durationMs: Date.now() - turnStartTime,
          usage: collector.usage,
          model: gw.config?.agent?.model,
        })
        if (footer) answer += footer
      }
      const maxLen = Number(gw.config.agent?.maxMessageLength) || 4000
      const chunks = answer ? splitText(answer, maxLen) : ['']
      if (stream) {
        await scheduler?.flush()
        await stream.finalize(chunks[0] || t('msg.no_response', {}, gw.resolveLocale(input)))
        for (let i = 1; i < chunks.length; i++) await reply({ text: chunks[i] })
        if (allFiles.length) await reply({ files: allFiles })
      } else {
        for (let i = 0; i < chunks.length; i++) {
          await reply({ text: chunks[i] || undefined, files: i === 0 ? allFiles : [] })
        }
      }
      const chatTtsPref = gw.chatTts.get(chat.target?.chatId)
      const speak = shouldSpeakReply({
        globalTts: Boolean(gw.config.tts?.enabled),
        voiceMode: gw.tg().voiceMode || 'mirror',
        inboundWasVoice: Boolean(inboundWasVoice),
        userPref: gw.voicePrefs.get(userId),
        chatPref: chatTtsPref,
      })
      if (speak && !signal.aborted) {
        const isVoiceSummary = gw.config.tts?.voiceSummary === true
        const ttsText = prepareTtsText(answer, gw.config.tts?.maxChars, { voiceSummary: isVoiceSummary })
        if (ttsText) {
          try {
            const spoken = await speakText(gw.baseUrl(), ttsText, signal)
            const voiceFile = await toTelegramVoiceFile(spoken, { logger: gw.ctx.logger })
            if (!signal.aborted && voiceFile) await reply({ files: [voiceFile] })
          } catch (e) {
            if (!signal?.aborted) gw.ctx.logger?.warn?.(`tts: ${e.message}`)
          }
        }
      }
      const budgetThreshold = Number(tg.budgetAlertThresholdUsd || 0)
      if (budgetThreshold > 0) {
        const stats = extractSessionStats(chat)
        const cost = calculateEstimatedCostUsd({
          inputTokens: stats.promptTokens,
          outputTokens: stats.completionTokens,
          cacheReadTokens: stats.cachedTokens,
        }, gw.config?.agent?.model)
        const warning = checkBudgetThreshold({ currentSpendUsd: cost, thresholdUsd: budgetThreshold })
        if (warning && !chat.budgetWarned) {
          chat.budgetWarned = true
          gw.sendAlert('status', {
            title: 'Budget Alert',
            details: `${warning.message} (Chat: ${input.chatId})`,
          }).catch((e) => { gw.logger?.debug?.('budgetAlert send error:', e?.message || e) })
        }
      }
      if (gw.config?.memory?.enabled !== false && userId && answer && input.text) {
        recordTurnMemory({
          config: gw.config.memory,
          userId,
          userText: input.text,
          assistantText: answer,
          logger: gw.ctx?.logger,
        }).catch?.((recErr) => {
          gw.ctx?.logger?.debug?.(`[memory-brain] recordTurnMemory error: ${recErr?.message || recErr}`)
        })
      }
    } catch (err) {
      // Stale edits must not overwrite the error message (#216)
      scheduler?.cancel()
      if (!signal?.aborted) {
        gw.sendAlert('error', {
          code: err?.code || 'EXCEPTION',
          message: err?.message || String(err),
          sessionId,
          chatId: input.chatId,
          threadId: input.threadId,
        }).catch((e) => { gw.recordApiFailure('turn_catch.sendAlert', e) })
        try {
          const excMsg = t('msg.exception', { message: err.message }, gw.resolveLocale(input))
          if (stream) await stream.finalize(excMsg)
          else await reply(excMsg)
        } catch (repErr) {
          gw.recordApiFailure('reply.exception_turn', repErr)
        }
      }
    } finally {
      stopTyping()
      // Drop pending edits: after finalize/abort nothing may overwrite the
      // delivered message (#216)
      scheduler?.cancel()
      if (progress) try { await progress.remove() } catch (err) { gw.logger?.debug?.('progress.remove failed in finally:', err?.message || err) }
      if (typeof react === 'function') react('').catch?.((e) => { gw.logger?.debug?.('react clear error in finally:', e?.message || e) })
      // Ownership-scoped cleanup (#211): if a newer turn already took over the
      // chat state, this stale turn must leave it alone.
      if (chat.turnOwner === turnOwner) {
        chat.turnActive = false
        chat.abort = undefined
        gw.pending.delete(sessionId)
      }
    }
  }
