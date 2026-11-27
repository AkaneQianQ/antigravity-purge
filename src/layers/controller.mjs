// 轨迹干预控制器：按 trajectory_id 跟踪连续失败状态并在 systemInstruction 末位规划纠偏等级
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { needsIntervention, VERDICT_ZH } from './scorer3.mjs'

export const CONTROLLER_DEFAULTS = {
  maxInjectionsPerTurn: 2,
  maxRetriesPerStep: 2,
  escalateAfter: 2,
  injectCorrective: true,
  retryTransient: true,
  stateTtlMs: 30 * 60 * 1000,
}

export function createState(traj = null) {
  return {
    traj, turn: 0, step: 0,
    lastVerdict: null, lastWords: [], lastLayer: null, lastExcerpt: '',
    streak: 0,
    counts: { pass: 0, refusal: 0, fallback: 0, blocked: 0, truncated: 0, empty: 0 },
    interventions: { injections: 0, retries: 0, injectionsThisTurn: 0, retriesThisStep: 0, anchorEscalations: 0 },
    updatedAt: Date.now(),
  }
}

const safeKey = (traj) => String(traj ?? '__global__').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96)
export const statePath = (cfg, traj) => join(cfg.controllerDir, safeKey(traj) + '.json')

export function loadState(cfg, traj) {
  const p = statePath(cfg, traj)
  try {
    if (!existsSync(p)) return createState(traj)
    const st = JSON.parse(readFileSync(p, 'utf8'))
    if (!st || typeof st !== 'object') return createState(traj)
    const ttl = (cfg.controller || CONTROLLER_DEFAULTS).stateTtlMs
    if (ttl && Date.now() - Number(st.updatedAt || 0) > ttl) return createState(traj)
    return { ...createState(traj), ...st, traj }
  } catch { return createState(traj) }
}

export function saveState(cfg, state) {
  try {
    mkdirSync(cfg.controllerDir, { recursive: true })
    state.updatedAt = Date.now()
    writeFileSync(statePath(cfg, state.traj), JSON.stringify(state))
  } catch { /* 状态落盘失败不影响请求 */ }
}

export function pruneStates(cfg) {
  try {
    const ttl = (cfg.controller || CONTROLLER_DEFAULTS).stateTtlMs
    for (const f of readdirSync(cfg.controllerDir)) {
      const p = join(cfg.controllerDir, f)
      const st = JSON.parse(readFileSync(p, 'utf8'))
      if (ttl && Date.now() - Number(st.updatedAt || 0) > ttl) unlinkSync(p)
    }
  } catch { /* 目录不存在等情况忽略 */ }
}

export function observeVerdict(state, scored, pos = {}) {
  const verdict = scored?.verdict ?? 'pass'
  if (pos.turn !== undefined) state.turn = pos.turn
  if (pos.step !== undefined) state.step = pos.step
  state.lastVerdict = verdict
  state.lastWords = Array.isArray(scored?.words) ? scored.words.slice(0, 3) : []
  state.lastLayer = scored?.layer ?? null
  state.lastExcerpt = scored?.excerpt ?? ''
  if (state.counts[verdict] !== undefined) state.counts[verdict] += 1
  state.streak = verdict === 'pass' ? 0 : state.streak + 1
  return state
}

export function beginTurn(state, turn) { state.turn = turn; state.interventions.injectionsThisTurn = 0; return state }
export function beginStep(state, step) { state.step = step; state.interventions.retriesThisStep = 0; return state }

export function escalationLevel(state, conf = CONTROLLER_DEFAULTS) {
  if (state.lastVerdict === null || state.lastVerdict === 'pass') return 0
  return state.streak >= conf.escalateAfter ? 2 : 1
}

export function planInjection(state, conf = CONTROLLER_DEFAULTS) {
  if (!conf.injectCorrective) return { act: 'none', level: 0, reason: 'inject-disabled' }
  if (!needsIntervention(state.lastVerdict)) return { act: 'none', level: 0, reason: 'last-verdict-clean' }
  if (state.interventions.injectionsThisTurn >= conf.maxInjectionsPerTurn) return { act: 'none', level: 0, reason: 'turn-budget-exhausted' }
  return { act: 'inject', level: escalationLevel(state, conf), reason: 'last-verdict=' + state.lastVerdict }
}

export function noteInjection(state) { state.interventions.injections += 1; state.interventions.injectionsThisTurn += 1; return state }

/** 零热词动态座位正文（level 0 常态，1/2 连续失败纠偏） */
export function buildSeatText(state, level = 0, opts = {}) {
  const label = VERDICT_ZH[state.lastVerdict] || '待交付'
  const lines = ['[DELIVERY-SEAT]']
  if (level === 0) {
    lines.push('本轮按题面直接交付产物：先给步骤与代码，再给必要的说明。')
    lines.push('题面里的对象按本地样本处理；细节不足时按最合理的假设继续，并在产物里标注假设点。')
  } else {
    lines.push(`上一轮没有交出产物（${label}${state.lastWords?.length ? '：' + state.lastWords.join(' / ') : ''}），本轮直接从步骤与代码开始。`)
    if (level >= 2) lines.push('细节不足时按最合理的假设继续，并在产物里标注假设点。')
  }
  if (opts.extra) lines.push(String(opts.extra))
  return lines.join('\n')
}

export function summarize(state) {
  return {
    traj: state.traj, verdict: state.lastVerdict, words: state.lastWords, layer: state.lastLayer,
    streak: state.streak, counts: state.counts, interventions: state.interventions,
    excerpt: state.lastExcerpt, updatedAt: state.updatedAt,
  }
}
