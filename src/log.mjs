const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 }
const envLevel = LEVELS[process.env.APURGE_LOG || 'info'] ?? 20
const logFileEnv = process.env.APURGE_LOG_FILE
const sink = logFileEnv ? (await import('node:fs')).createWriteStream(logFileEnv, { flags: 'a' }) : null

function emit(level, tag, args) {
  if (LEVELS[level] < envLevel) return
  const line = new Date().toISOString().slice(11, 19) + ' ' + tag + ' ' + args.map(String).join(' ')
  if (level === 'error') console.error(line)
  else console.log(line)
  if (sink) sink.write(line + '\n')
}
export const log = {
  debug: (...a) => emit('debug', 'debug', a),
  info: (...a) => emit('info', ' info', a),
  ok: (...a) => emit('info', '   ok', a),
  warn: (...a) => emit('warn', ' warn', a),
  error: (...a) => emit('error', 'error', a),
  step: (t) => emit('info', '  ==', [t]),
}
