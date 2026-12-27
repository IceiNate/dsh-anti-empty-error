/**
 * anti-empty-error — stop a turn from silently dying on a response that carries
 * no content.
 *
 * The DeepSeek adapters classify a reply as EMPTY_RESPONSE only when it has
 * *zero* content blocks. A reply whose single text block is nothing but
 * tool-call control residue (`</｜DSML｜ invoke>`, `<parameter name="x">`, …)
 * has one block, so it is a normal `stop`: the turn settles, the user sees a
 * dead conversation, and the existing retry policy never fires.
 *
 * This plugin sits on the `llm/stream` waterfall. It never rewrites the
 * request and never touches history; it only watches the stream and, when a
 * response turns out to carry no visible content, replaces the final `finish`
 * chunk with an EMPTY_RESPONSE failure. `dsh-agent-loop` then takes its normal
 * error path (on DSH 0.4 it records a non-surface `assistant/attempt` and
 * emits `agent/request-finish`; on 0.2.2 it emits `agent/request-error`), and
 * the built-in `dsh-llm-retry` retries the same step under the configured
 * policy.
 *
 * @module anti-empty-error
 */

import { detectLeakedToolCall, visibleLength } from './detect.js'

export const name = 'anti-empty-error'

/** Failure code understood by the built-in retry policy (retryable by default). */
const EMPTY_RESPONSE_CODE = 'EMPTY_RESPONSE'

/** Defaults; every field is optional in `cordis.patch.yml`. */
export const DEFAULT_CONFIG = Object.freeze({
  /** Master switch. */
  enabled: true,
  /** Detect and log, but let the broken stream through (for the first run). */
  dryRun: false,
  /** Retry when the response has no visible content left after stripping markers. */
  retryOnResidueOnly: true,
  /** Retry when a tool call leaked into the text channel instead of running. */
  catchLeakedToolCalls: true,
  /** Treat a thinking-only reply (reasoning, no text, no tool call) as empty. */
  treatReasoningOnlyAsDegenerate: true,
  /** Only act on requests the agent loop stamped with a `sessionId`. */
  onlySessionRequests: true,
  /** Bytes of assistant text kept for inspection; longer replies are tail-truncated. */
  maxTextBytes: 262144,
  /** Extra marker patterns, given as regex source strings. */
  extraStripPatterns: [],
  /** Log each rewrite at warn level. */
  debug: true,
})

/**
 * Merge user config over defaults and compile the pattern strings.
 * @param raw - config object from `cordis.patch.yml`.
 * @returns a complete config with compiled `extraPatterns`.
 */
export function normalizeConfig(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const config = { ...DEFAULT_CONFIG, ...input }
  const compiled = []
  const sources = Array.isArray(config.extraStripPatterns) ? config.extraStripPatterns : []
  for (const source of sources) {
    if (typeof source !== 'string' || source.trim() === '') continue
    try { compiled.push(new RegExp(source, 'gu')) } catch { /* ignore an unusable pattern */ }
  }
  config.extraPatterns = compiled
  config.maxTextBytes = Number.isFinite(config.maxTextBytes) && config.maxTextBytes > 1024
    ? Math.floor(config.maxTextBytes)
    : DEFAULT_CONFIG.maxTextBytes
  return config
}

/**
 * Decide whether this request is a conversation turn worth guarding.
 * The agent loop stamps `sessionId` onto every request it builds
 * (`dsh-agent-loop/src/agent.ts`, the request passed to `llm.stream`), so
 * that is the working test. Requests without one are hand-built calls that
 * own their own retry story; a request that ever declares a `purpose` is
 * treated as auxiliary and skipped too.
 * @param options - the request seen at the waterfall.
 * @param config - normalized config.
 * @returns whether the response should be inspected.
 */
export function shouldInspect(options, config) {
  if (!options || typeof options !== 'object') return false
  if (!config.onlySessionRequests) return true
  if (options.purpose !== undefined && options.purpose !== null) return false
  return options.sessionId !== undefined && options.sessionId !== null
}

/** Append text while keeping the buffer bounded (head + tail are preserved). */
function appendText(state, text, limit) {
  state.text += text
  state.bytes += text.length
  if (state.text.length <= limit * 2) return
  state.text = state.text.slice(0, limit) + '\n' + state.text.slice(-limit)
}

/** Track the facts we need from one stream chunk; never throws. */
function trackChunk(state, chunk, config) {
  if (!chunk || typeof chunk !== 'object') return
  switch (chunk.type) {
    case 'text-delta':
      if (typeof chunk.text === 'string') appendText(state, chunk.text, config.maxTextBytes)
      break
    case 'reasoning-delta':
      state.sawReasoning = true
      break
    case 'tool-call-delta':
      state.sawToolCall = true
      break
    case 'block-start':
      if (chunk.blockType === 'tool-call' || chunk.blockType === 'tool_use') state.sawToolCall = true
      break
    case 'block-end': {
      const block = chunk.block
      if (!block || typeof block !== 'object') break
      if (block.type === 'tool-call' || block.type === 'tool_use') state.sawToolCall = true
      if (block.type === 'text' && typeof block.text === 'string' && state.text.length === 0) {
        appendText(state, block.text, config.maxTextBytes)
      }
      break
    }
    default:
      break
  }
}

/**
 * Judge a finished (non-tool-call) response.
 * @param state - accumulated stream facts.
 * @param config - normalized config.
 * @returns `{code, kind}` when the response should be retried, else `null`.
 */
export function analyze(state, config) {
  if (state.sawToolCall) return null

  if (config.retryOnResidueOnly) {
    const visible = visibleLength(state.text, config.extraPatterns)
    if (visible === 0) {
      const blank = state.text.trim() === ''
      if (blank && state.sawReasoning && !config.treatReasoningOnlyAsDegenerate) return null
      return { code: EMPTY_RESPONSE_CODE, kind: blank ? 'empty-response' : 'control-residue' }
    }
  }

  if (config.catchLeakedToolCalls) {
    const leaked = detectLeakedToolCall(state.text)
    if (leaked) return { code: EMPTY_RESPONSE_CODE, kind: leaked.kind }
  }

  return null
}

/** Replace a successful finish with an EMPTY_RESPONSE failure. */
function rewriteFinish(chunk, verdict) {
  const detail = verdict.kind === 'leaked-tool-call'
    ? 'the model wrote a tool call into the text channel, so no tool ran'
    : 'the model returned only tool-call control markers, with no visible content'
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: verdict.code,
        message: `anti-empty-error: ${detail}; the step is retried.`,
      },
    },
  }
}

/**
 * Wrap a chunk stream, converting an empty `stop` into a retryable failure.
 * Any internal error degrades to plain pass-through: the stream is never lost.
 * @param stream - chunks from the adapter.
 * @param config - normalized config.
 * @param report - callback receiving the verdict (for logging).
 * @yields the original chunks, with at most the final one replaced.
 */
export async function* guardStream(stream, config, report = () => {}) {
  const state = { text: '', bytes: 0, sawToolCall: false, sawReasoning: false }
  for await (const chunk of stream) {
    try { trackChunk(state, chunk, config) } catch { /* tracking is best-effort */ }

    const isStop = chunk && chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'stop'
    if (isStop) {
      let verdict = null
      try { verdict = analyze(state, config) } catch { verdict = null }
      if (verdict) {
        try { report(verdict) } catch { /* reporting is best-effort */ }
        if (!config.dryRun) {
          yield rewriteFinish(chunk, verdict)
          continue
        }
      }
    }
    yield chunk
  }
}

/** Log one rewrite without letting a logger failure break the call. */
function makeReporter(ctx, config) {
  return (verdict) => {
    if (!config.debug) return
    const line = `[anti-empty-error] retry: ${verdict.kind} -> ${verdict.code}`
    try {
      const logger = ctx?.logger
      if (logger && typeof logger.warn === 'function') logger.warn(line)
      else if (logger && typeof logger.info === 'function') logger.info(line)
      else console.warn(line)
    } catch { /* ignore */ }
  }
}

/**
 * Register the guard on the LLM stream waterfall.
 * @param ctx - cordis context.
 * @param rawConfig - plugin config from the profile patch.
 */
export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) return
  const report = makeReporter(ctx, config)

  ctx.on('llm/stream', (options, next) => {
    let inspect = false
    try { inspect = shouldInspect(options, config) } catch { inspect = false }
    if (!inspect) return next()

    const stream = next()
    try {
      return guardStream(stream, config, report)
    } catch {
      return stream
    }
  })
}
