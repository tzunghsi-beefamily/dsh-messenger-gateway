import { t } from './locales/index.js'
import {
  parseCallbackData, parseAskCallback, targetMatchesAsk,
  releaseCallbacks, buildMultiSelectKeyboard, indexCallbacks, REMOVE_KEYBOARD
} from './ask.js'
import {
  listModelCatalog, buildProvidersKeyboard, buildModelsKeyboard,
  getStoredModelSelection
} from './models.js'
import { findStoredSession } from './session-index.js'
import { SESSION_TAP_PREFIX } from './session-buttons.js'

/** Minimal HTML escaping for Telegram html parse mode. */
const esc = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export async function handleGatewayCallback(gw, cb) {
    if (cb.userId && !gw.isUserAllowed(cb.userId)) {
      try { await cb.answer(t('msg.not_allowed', {}, 'en')) } catch (err) { gw.recordApiFailure('cb.answer.not_allowed', err) }
      return
    }
    const indexed = gw.callbackIndex.get(cb.data)
    const { token, buttonId } = parseCallbackData(cb.data)
    const askToken = indexed || token
    if (askToken && gw.pendingAsks.has(askToken)) {
      const pending = gw.pendingAsks.get(askToken)
      if (!targetMatchesAsk(pending, cb)) {
        await cb.answer(t('ask.other_chat', {}, 'en'))
        return
      }
      const action = parseAskCallback(cb.data)
      if (pending.isMulti) {
        if (action.kind === 'toggle') {
          if (pending.selected.has(action.id)) pending.selected.delete(action.id)
          else pending.selected.add(action.id)
          releaseCallbacks(gw.callbackIndex, pending.callbackKeys)
          const nextKb = buildMultiSelectKeyboard(askToken, pending.options, pending.selected, pending.page, pending.pageSize, pending.payload)
          pending.callbackKeys = nextKb.callbackKeys
          indexCallbacks(gw.callbackIndex, nextKb.callbackKeys, askToken)
          try {
            if (cb.editReplyMarkup) await cb.editReplyMarkup(nextKb.replyMarkup)
            else await cb.editMessage(cb.message?.text || 'Selection', nextKb.replyMarkup)
          } catch (err) {
            gw.recordApiFailure('cb.editMessage.ask_multi_toggle', err)
          }
          await cb.answer(pending.selected.has(action.id) ? 'Selected' : 'Deselected')
          return
        }
        if (action.kind === 'page') {
          pending.page = action.page
          releaseCallbacks(gw.callbackIndex, pending.callbackKeys)
          const nextKb = buildMultiSelectKeyboard(askToken, pending.options, pending.selected, pending.page, pending.pageSize, pending.payload)
          pending.callbackKeys = nextKb.callbackKeys
          indexCallbacks(gw.callbackIndex, nextKb.callbackKeys, askToken)
          try {
            if (cb.editReplyMarkup) await cb.editReplyMarkup(nextKb.replyMarkup)
            else await cb.editMessage(cb.message?.text || 'Selection', nextKb.replyMarkup)
          } catch (err) {
            gw.recordApiFailure('cb.editMessage.ask_multi_page', err)
          }
          await cb.answer()
          return
        }
        if (action.kind === 'done') {
          gw.pendingAsks.delete(askToken)
          clearTimeout(pending.timer)
          releaseCallbacks(gw.callbackIndex, pending.callbackKeys)
          await cb.answer('OK')
          try { await cb.editMessage(cb.message?.text || 'Done', REMOVE_KEYBOARD) } catch (err) { gw.recordApiFailure('cb.editMessage.ask_multi_done', err) }
          pending.resolve({ buttonId: 'done', selected: Array.from(pending.selected), data: cb.data })
          return
        }
        if (action.kind === 'cancel') {
          gw.pendingAsks.delete(askToken)
          clearTimeout(pending.timer)
          releaseCallbacks(gw.callbackIndex, pending.callbackKeys)
          await cb.answer('Cancelled')
          try { await cb.editMessage(cb.message?.text || 'Cancelled', REMOVE_KEYBOARD) } catch (err) { gw.recordApiFailure('cb.editMessage.ask_multi_cancel', err) }
          pending.resolve({ buttonId: 'cancel', selected: [], data: cb.data })
          return
        }
      }
      gw.pendingAsks.delete(askToken)
      clearTimeout(pending.timer)
      releaseCallbacks(gw.callbackIndex, pending.callbackKeys)
      const chosen = action.id || buttonId
      // Make the outcome explicit. Editing used to leave only the original
      // "Auto review denied..." body after the keyboard was removed, which
      // looked as if the approval itself had been denied.
      const locale = gw.resolveLocale?.(pending.target) || 'en'
      const statusKey = chosen === 'allow_once' || chosen === 'allow' ? 'ask.resolved_approved'
        : chosen === 'allow_session' ? 'ask.resolved_trusted'
        : chosen === 'deny' || chosen === 'reject' ? 'ask.resolved_rejected'
        : chosen === 'steer' ? 'ask.resolved_steer'
        : undefined
      const statusText = statusKey ? t(statusKey, {}, locale) : 'OK'
      const originalText = cb.message?.text || ''
      const resolvedText = statusKey && originalText ? `${originalText}\n\n<b>${statusText}</b>` : (originalText || 'Done')
      await cb.answer(statusText)
      try { await cb.editMessage(resolvedText, REMOVE_KEYBOARD) } catch (err) { gw.recordApiFailure('cb.editMessage.ask_single_done', err) }
      pending.resolve({ buttonId: chosen, data: cb.data })
      return
    }

    // Tap-to-attach: a button from the /sessions list switches this chat to that
    // session without typing or copying the id. `sess:<8 chars of the id>` stays
    // small enough for Telegram's 64-byte callback_data limit.
    if (cb.data?.startsWith(SESSION_TAP_PREFIX)) {
      const tap = cb.data.slice(SESSION_TAP_PREFIX.length)
      const input = {
        platform: cb.platform,
        chatId: cb.chatId,
        threadId: cb.threadId || 0,
        userId: cb.userId,
      }
      const target = tap ? findStoredSession(tap, { home: gw.dshHome, includeSubagents: true }) : undefined
      if (!target) {
        await cb.answer('清單已過期，請重新打 /sessions')
        return
      }
      if (target.subagent) {
        await cb.answer(`子 agent session（depth ${target.depth}）不建議接續`)
        return
      }
      await cb.answer('已接續')
      try {
        await gw.attachToSession(input, target.id)
        gw.chatSessionList?.delete(gw.sessionKeyFor(input))
      } catch (err) {
        gw.recordApiFailure('cb.attach.session', err)
        gw.ctx.logger?.warn?.(`attach session from button: ${err?.message || err}`)
        return
      }
      const text = [
        `🔗 已接續 <code>${esc(target.id)}</code>`,
        esc(target.title || '(無標題)'),
        target.cwd ? `目錄:<code>${esc(target.cwd)}</code>` : '',
        '',
        '之後的訊息都會進這個 session。要回到預設，打 <code>/detach</code>。',
      ].filter(Boolean).join('\n')
      try {
        if (cb.editMessage) await cb.editMessage(text, REMOVE_KEYBOARD)
      } catch (err) {
        gw.recordApiFailure('cb.editMessage.attach_session', err)
      }
      return
    }

    // Model picker interactive flow
    if (cb.data?.startsWith('mdl:')) {
      const parts = cb.data.split(':')
      const sub = parts[1]
      // Step 2: Selected provider -> show its models (10 per page)
      if (sub === 'p') {
        const providerId = parts.slice(2).join(':')
        const current = gw.resolveAgentModel()
        const catalog = await listModelCatalog(gw.ctx, current)
        const models = catalog.modelsByProvider.get(providerId) || []
        if (!models.length) {
          await cb.answer(t('model.no_models', {}, 'en'))
          return
        }
        const kb = buildModelsKeyboard(providerId, models, current.model, 0)
        await cb.answer()
        const text = [
          `🤖 <b>Provider:</b> <code>${providerId}</code>`,
          `Select model (page ${kb.page + 1}/${kb.totalPages}):`,
        ].join('\n')
        try {
          if (cb.editMessage) await cb.editMessage(text, kb)
        } catch (err) {
          gw.recordApiFailure('cb.editMessage.model_picker_provider', err)
        }
        return
      }
      // Pagination for models
      if (sub === 'pg') {
        const page = parseInt(parts[parts.length - 1], 10) || 0
        const providerId = parts.slice(2, -1).join(':')
        const current = gw.resolveAgentModel()
        const catalog = await listModelCatalog(gw.ctx, current)
        const models = catalog.modelsByProvider.get(providerId) || []
        const kb = buildModelsKeyboard(providerId, models, current.model, page)
        await cb.answer()
        const text = [
          `🤖 <b>Provider:</b> <code>${providerId}</code>`,
          `Select model (page ${kb.page + 1}/${kb.totalPages}):`,
        ].join('\n')
        try {
          if (cb.editMessage) await cb.editMessage(text, kb)
        } catch (err) {
          gw.recordApiFailure('cb.editMessage.model_picker_page', err)
        }
        return
      }
      // Back to providers
      if (sub === 'back') {
        const current = gw.resolveAgentModel()
        const catalog = await listModelCatalog(gw.ctx, current)
        const kb = buildProvidersKeyboard(catalog.providers, current)
        await cb.answer()
        const text = [
          '🤖 <b>Choose Provider:</b>',
          `Current: <code>${current.provider}/${current.model}</code>`,
        ].join('\n')
        try {
          if (cb.editMessage) await cb.editMessage(text, kb)
        } catch (err) {
          gw.recordApiFailure('cb.editMessage.model_picker_back', err)
        }
        return
      }
      // Select model
      if (sub === 's') {
        const key = parts[2]
        const stored = getStoredModelSelection(key)
        if (!stored) {
          await cb.answer(t('ask.expired', {}, 'en'))
          return
        }
        const { provider, model } = stored
        try {
          let saved = false
          const adm = gw.ctx.get?.('agentDefaultModel') || gw.ctx.agentDefaultModel
          if (adm?.saveSelection) {
            await adm.saveSelection({ provider, model })
            saved = true
          }
          if (!saved && gw.hooks?.persistAgentModel) {
            await gw.hooks.persistAgentModel({ provider, model })
            saved = true
          }
          gw.config.agent = { ...gw.config.agent, provider, model }
          await cb.answer(t('ask.chose', { choice: model }, 'en'))
          try {
            if (cb.editMessage) await cb.editMessage(t('model.switched', { provider, model }, 'en'), REMOVE_KEYBOARD)
          } catch (err) {
            gw.recordApiFailure('cb.editMessage.model_picker_switched', err)
          }
        } catch (err) {
          await cb.answer(`Error: ${err.message}`)
        }
        return
      }
      if (sub === 'cur') {
        await cb.answer()
        return
      }
    }

    await cb.answer()
  }
