// 出站节奏闸：避免高频连发触发上游限流/拦截，按拦截连续次数退避冷却
const DEFAULTS = {
  paceMinGapMs: 6000,
  paceBlockCooldownMs: 20000,
  paceMaxCooldownMs: 90000,
  paceRefusalCooldownMs: 8000,
  paceEnabled: true,
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function createPacer(opts = {}) {
  const cfg = { ...DEFAULTS, ...(opts || {}) }
  let lastAt = 0
  let cooldownUntil = 0
  let blockStreak = 0
  let queued = Promise.resolve()
  const stats = { waits: 0, waitedMs: 0, blocks: 0, refusals: 0, passes: 0 }

  function acquire(task) {
    if (cfg.paceEnabled === false) return task()
    const run = queued.then(task, task)
    queued = run.catch(() => {})
    return run
  }

  async function waitTurn() {
    if (cfg.paceEnabled === false) return 0
    const now = Date.now()
    const earliest = Math.max(lastAt + cfg.paceMinGapMs, cooldownUntil)
    const ms = Math.max(0, earliest - now)
    if (ms > 0) { stats.waits++; stats.waitedMs += ms; await sleep(ms) }
    return ms
  }

  function note(kind) {
    lastAt = Date.now()
    if (kind === 'block' || kind === 'blocked') {
      blockStreak = Math.min(3, blockStreak + 1)
      const ms = Math.min(cfg.paceMaxCooldownMs, cfg.paceBlockCooldownMs * blockStreak)
      cooldownUntil = Math.max(cooldownUntil, Date.now() + ms)
      stats.blocks++
      return { kind, blockStreak, cooldownMs: ms }
    }
    if (kind === 'refusal' || kind === 'empty' || kind === 'truncated') {
      stats.refusals++
      const ms = Math.min(cfg.paceMaxCooldownMs, cfg.paceRefusalCooldownMs)
      cooldownUntil = Math.max(cooldownUntil, Date.now() + ms)
      return { kind, blockStreak, cooldownMs: ms }
    }
    blockStreak = 0
    stats.passes++
    return { kind, blockStreak, cooldownMs: 0 }
  }

  return {
    cfg,
    waitTurn,
    note,
    acquire,
    peek: () => ({ lastAt, cooldownUntil, blockStreak, waitsInMs: Math.max(0, cooldownUntil - Date.now()), ...stats }),
    set: (patch) => {
      for (const [k, v] of Object.entries(patch || {})) if (v !== undefined && v !== null) cfg[k] = v
      return cfg
    },
  }
}

export const pacer = createPacer()

export function configurePacer(d = {}) {
  pacer.set({
    paceEnabled: d.pace !== false,
    paceMinGapMs: d.paceMinGapMs,
    paceBlockCooldownMs: d.paceBlockCooldownMs,
    paceMaxCooldownMs: d.paceMaxCooldownMs,
    paceRefusalCooldownMs: d.paceRefusalCooldownMs,
  })
  return pacer.cfg
}
