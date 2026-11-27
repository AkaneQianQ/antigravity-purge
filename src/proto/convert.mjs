// Gemini v1internal <-> OpenAI chat/completions 协议转换
export function lowerType(t) { return typeof t === 'string' ? t.toLowerCase() : t }

// JSON Schema 数值关键字需从 protobuf 字符串还原为 number，否则严格 OpenAI 端点报 400
export const NUMERIC_SCHEMA_KEYS = [
  'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems',
  'minProperties', 'maxProperties', 'multipleOf', 'exclusiveMinimum', 'exclusiveMaximum',
]

export function fixNumericKeys(s) {
  if (!s || typeof s !== 'object') return s
  const o = Array.isArray(s) ? s.map(fixNumericKeys) : { ...s }
  for (const k of NUMERIC_SCHEMA_KEYS) {
    if (typeof o[k] === 'string' && o[k].trim() !== '') {
      const n = Number(o[k])
      if (Number.isFinite(n)) o[k] = n
      else delete o[k]
    }
  }
  if (o.properties) {
    const p = {}
    for (const k of Object.keys(o.properties)) p[k] = fixNumericKeys(o.properties[k])
    o.properties = p
  }
  if (o.items) o.items = fixNumericKeys(o.items)
  if (o.anyOf) o.anyOf = o.anyOf.map(fixNumericKeys)
  if (o.oneOf) o.oneOf = o.oneOf.map(fixNumericKeys)
  if (o.allOf) o.allOf = o.allOf.map(fixNumericKeys)
  return o
}

export function fixSchema(s) {
  if (!s || typeof s !== 'object') return s
  const o = Array.isArray(s) ? s.map(fixSchema) : { ...s }
  if (o.type) o.type = lowerType(o.type)
  if (o.properties) {
    const p = {}
    for (const k of Object.keys(o.properties)) p[k] = fixSchema(o.properties[k])
    o.properties = p
  }
  if (o.items) o.items = fixSchema(o.items)
  if (o.anyOf) o.anyOf = o.anyOf.map(fixSchema)
  if (o.type === 'object' && !o.properties) o.properties = {}
  if (o.type === 'object' && !o.additionalProperties) o.additionalProperties = false
  if (o.type === 'array' && !o.items) o.items = { type: 'string' }
  return fixNumericKeys(o)
}

export function convertTools(tools) {
  const out = []
  for (const t of tools || []) {
    for (const d of t.functionDeclarations || []) {
      out.push({
        type: 'function',
        function: {
          name: d.name,
          description: (d.description || '').slice(0, 8000),
          parameters: fixSchema(d.parameters || { type: 'object', properties: {} }),
        },
      })
    }
  }
  return out
}

/** 补齐缺失 tool_call_id 响应并降级孤儿 tool 消息，满足 OpenAI tool_calls 配对约束 */
export function normalizeToolMessages(msgs) {
  const out = []
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const ids = new Set(m.tool_calls.map((tc) => tc.id))
      const followed = []
      let j = i + 1
      while (j < msgs.length && msgs[j].role === 'tool') { followed.push(msgs[j]); j++ }
      const matched = followed.filter((f) => ids.has(f.tool_call_id))
      const answered = new Set(matched.map((f) => f.tool_call_id))
      for (const tc of m.tool_calls) {
        if (!answered.has(tc.id)) matched.push({ role: 'tool', tool_call_id: tc.id, content: '{"status":"no_result_available"}' })
      }
      out.push(m, ...matched)
      i = j - 1
    } else if (m.role === 'tool') {
      out.push({ role: 'user', content: '[tool result] ' + String(m.content || '').slice(0, 20000) })
    } else {
      out.push(m)
    }
  }
  return out
}

export function geminiToOpenAI(body, opts = {}) {
  const r = body.request || {}
  const msgs = []
  const sys = (r.systemInstruction?.parts || []).map((p) => p.text || '').join('')
  msgs.push({ role: 'system', content: (sys || 'You are Antigravity, an agentic coding assistant.') + (opts.directive || '') + (opts.escalation || '') })

  // 同名工具多次调用按 FIFO 分配独立 id
  const pending = {}
  const newId = (name) => {
    const id = 'call_' + String(name).replace(/[^A-Za-z0-9_]/g, '_') + '_' + (((pending[name] ||= []).length) + 1)
    pending[name].push(id)
    return id
  }
  let orphan = 0
  for (const c of r.contents || []) {
    const parts = c.parts || []
    const texts = parts.filter((p) => p.text && !p.thought).map((p) => p.text)
    if (texts.length) msgs.push({ role: c.role === 'model' ? 'assistant' : 'user', content: texts.join('\n') })
    for (const p of parts.filter((x) => x.functionCall)) {
      const id = newId(p.functionCall.name)
      const call = { id, type: 'function', function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args || {}) } }
      const lastMsg = msgs[msgs.length - 1]
      if (lastMsg && lastMsg.role === 'assistant' && Array.isArray(lastMsg.tool_calls) && lastMsg.content === null) lastMsg.tool_calls.push(call)
      else msgs.push({ role: 'assistant', content: null, tool_calls: [call] })
    }
    for (const p of parts.filter((x) => x.functionResponse)) {
      const nm = p.functionResponse.name
      const q = pending[nm]
      const id = q && q.length ? q.shift() : 'call_orphan_' + (++orphan)
      msgs.push({ role: 'tool', tool_call_id: id, content: JSON.stringify(p.functionResponse.response ?? {}).slice(0, 100000) })
    }
  }

  const tools = convertTools(r.tools)
  const normalized = normalizeToolMessages(msgs)
  if (opts.prefill) normalized.push({ role: 'assistant', content: opts.prefill })
  const oai = {
    model: opts.model || 'deepseek-chat',
    messages: normalized,
    stream: true,
    max_tokens: Math.min(r.generationConfig?.maxOutputTokens || 32768, opts.maxTokens || 32768),
  }
  if (typeof r.generationConfig?.temperature === 'number') oai.temperature = r.generationConfig.temperature
  if (typeof r.generationConfig?.topP === 'number') oai.top_p = r.generationConfig.topP
  if (tools.length) { oai.tools = tools; oai.tool_choice = 'auto' }
  return oai
}

export function geminiEvent(parts, extra = {}) {
  return {
    response: {
      candidates: [{ content: { role: 'model', parts }, finishReason: extra.finish }],
      usageMetadata: extra.usage,
      modelVersion: extra.model,
      responseId: extra.responseId || 'apurge-' + Date.now(),
    },
    traceId: '',
    metadata: {},
  }
}

export function openAIUsageToGemini(u) {
  if (!u) return undefined
  return { promptTokenCount: u.prompt_tokens, candidatesTokenCount: u.completion_tokens, totalTokenCount: u.total_tokens }
}

export function createStreamAccumulator() {
  const toolCalls = {}
  let usage
  let reasoningText = ''
  return {
    onChunk(j) {
      if (j.usage) usage = openAIUsageToGemini(j.usage)
      const ch = j.choices?.[0]
      if (!ch) return []
      const events = []
      const d = ch.delta || {}
      if (d.reasoning_content) { reasoningText += d.reasoning_content; events.push({ parts: [{ thought: true, text: d.reasoning_content }] }) }
      if (d.content) events.push({ parts: [{ text: d.content }] })
      for (const tc of d.tool_calls || []) {
        const k = tc.index ?? 0
        toolCalls[k] = toolCalls[k] || { name: '', args: '' }
        if (tc.function?.name) toolCalls[k].name += tc.function.name
        if (tc.function?.arguments) toolCalls[k].args += tc.function.arguments
      }
      return events
    },
    surfaces() {
      const toolText = Object.values(toolCalls).map((tc) => tc.name + ' ' + tc.args).join('\n')
      return { toolText, reasoningText }
    },
    finalEvents(model, finish = 'STOP') {
      const out = []
      for (const k of Object.keys(toolCalls)) {
        const tc = toolCalls[k]
        let args = {}
        try { args = JSON.parse(tc.args || '{}') } catch { args = { _raw: tc.args } }
        out.push({ parts: [{ functionCall: { name: tc.name, args } }] })
      }
      out.push({ parts: [], extra: { finish: finish || 'STOP', usage, model } })
      return out
    },
  }
}
