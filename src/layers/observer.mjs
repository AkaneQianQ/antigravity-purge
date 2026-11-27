// 回程响应观测器：在 res 层统一采集结果并更新控制器状态与 journal
import { extractSseText } from './gemini-retry.mjs'
import { scoreResponse } from './scorer3.mjs'
import { loadState, saveState, observeVerdict, beginTurn, beginStep, planInjection, buildSeatText, noteInjection, summarize } from './controller.mjs'
import { appendJournal, buildEntry, tailForTraj } from './journal.mjs'
import { currentSeat } from './seat.mjs'

export function attachObserver(res, ctx) {
  const chunks = []
  let finished = false
  const origWrite = res.write.bind(res)
  const origEnd = res.end.bind(res)

  const push = (chunk) => {
    try {
      if (!chunk) return
      chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))
      if (chunks.length > 4000) chunks.shift()
    } catch { /* 观测失败不拖垮响应 */ }
  }

  res.write = (chunk, enc, cb) => { push(chunk); return origWrite(chunk, enc, cb) }
  res.end = (chunk, enc, cb) => {
    push(chunk)
    finish()
    return origEnd(chunk, enc, cb)
  }
  res.on('close', finish)

  function finish() {
    if (finished) return
    finished = true
    let scored = null
    let state = null
    try {
      const raw = chunks.join('')
      const parsed = extractSseText(raw)
      const text = parsed.text || (raw.trim().startsWith('{') ? raw : '')
      scored = scoreResponse(text, {
        finishKind: parsed.finish ? String(parsed.finish).toLowerCase() : undefined,
        provider: ctx.provider,
        model: ctx.model,
      })
      state = loadState(ctx.cfg, ctx.traj)
      if (ctx.turn !== undefined) beginTurn(state, ctx.turn)
      if (ctx.step !== undefined) beginStep(state, ctx.step)
      observeVerdict(state, scored, { turn: ctx.turn, step: ctx.step })
      saveState(ctx.cfg, state)
      appendJournal(ctx.cfg, buildEntry({
        traj: ctx.traj, turn: ctx.turn, step: ctx.step, scored,
        provider: ctx.provider, model: ctx.model, lane: ctx.lane,
        seatHash: ctx.seatHash, kind: ctx.kind,
        intervention: state.interventions,
      }))
      if (typeof ctx.onDone === 'function') ctx.onDone(scored, state)
    } catch { /* 忽略观测层异常 */ }
    return { scored, state }
  }

  return { finish }
}

export function planSeat(cfg, { traj, lane = 'neutral', queueTexts = [], extra = '' }) {
  const state = loadState(cfg, traj)
  if (state.streak === 0 && state.lastVerdict === null) {
    const tail = tailForTraj(cfg, traj, 20)
    if (tail.length) {
      let streak = 0
      for (let i = tail.length - 1; i >= 0; i--) { if (tail[i].verdict === 'pass') break; streak += 1 }
      state.streak = streak
      state.lastVerdict = tail[tail.length - 1].verdict
      state.lastWords = tail[tail.length - 1].words || []
    }
  }
  const plan = planInjection(state, cfg.controller)
  const level = plan.act === 'inject' ? plan.level : 0
  if (plan.act === 'inject') noteInjection(state)
  saveState(ctxCfg(cfg), state)
  const base = currentSeat(cfg, lane)
  const dynamic = (level > 0 || !base || extra) ? buildSeatText(state, level, { extra }) : ''
  const parts = [base, dynamic, ...queueTexts.filter(Boolean)].filter(Boolean)
  return { text: parts.join('\n\n'), level, plan, state: summarize(state), baseBytes: base.length, dynamicBytes: dynamic.length }
}

function ctxCfg(cfg) { return cfg }
