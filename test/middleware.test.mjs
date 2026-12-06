import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, analyze, shouldInspect, normalizeConfig, guardStream } from '../lib/index.js'

const SESSION = { provider: 'test-provider', model: 'test-model', sessionId: 's-1' }

/** Minimal cordis context: records waterfall listeners. */
function makeCtx() {
  const listeners = new Map()
  const warnings = []
  return {
    listeners,
    warnings,
    on(event, handler) { listeners.set(event, handler) },
    logger: { warn: (line) => warnings.push(line) },
  }
}

const handlerOf = (ctx) => ctx.listeners.get('llm/stream')

const text = (s) => ({ type: 'text-delta', index: 0, text: s })

const RESIDUE_STREAM = () => [
  { type: 'block-start', index: 0, blockType: 'text' },
  text('\n'),
  text('</\uFF5CDSML\uFF5C invoke>\n</\uFF5CDSML\uFF5C calls>'),
  { type: 'block-end', index: 0, block: { type: 'text', text: '\n</\uFF5CDSML\uFF5C invoke>\n</\uFF5CDSML\uFF5C calls>' } },
  { type: 'usage', usage: { inputTokens: 5, outputTokens: 43 } },
  { type: 'finish', reason: { kind: 'stop' }, replayState: { blocks: [{ type: 'text' }] } },
]

const NORMAL_STREAM = () => [
  { type: 'block-start', index: 0, blockType: 'text' },
  text('All 42 tests pass.'),
  { type: 'block-end', index: 0, block: { type: 'text', text: 'All 42 tests pass.' } },
  { type: 'finish', reason: { kind: 'stop' } },
]

const TOOL_STREAM = () => [
  { type: 'block-start', index: 0, blockType: 'tool-call' },
  { type: 'tool-call-delta', index: 0, id: 't1', name: 'read', argumentsDelta: '{}' },
  { type: 'block-end', index: 0, block: { type: 'tool-call', id: 't1', name: 'read' } },
  { type: 'finish', reason: { kind: 'tool-calls' } },
]

async function drain(iterable) {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

const run = (config, options, stream) => {
  const ctx = makeCtx()
  apply(ctx, config)
  const handler = handlerOf(ctx)
  assert.ok(handler, 'llm/stream listener must be registered')
  return { ctx, result: handler(options, () => stream) }
}

test('residue-only reply becomes a retryable EMPTY_RESPONSE', async () => {
  const { result } = run({}, SESSION, RESIDUE_STREAM())
  const chunks = await drain(result)
  const last = chunks.at(-1)
  assert.equal(last.type, 'finish')
  assert.equal(last.reason.kind, 'error')
  assert.equal(last.reason.failure.code, 'EMPTY_RESPONSE')
  assert.equal(last.replayState, undefined, 'a degenerate attempt must not be replayable')
})

test('a normal reply passes through untouched', async () => {
  const { result } = run({}, SESSION, NORMAL_STREAM())
  const chunks = await drain(result)
  assert.deepEqual(chunks, NORMAL_STREAM())
})

test('a reply that ran a tool is never rewritten', async () => {
  const { result } = run({}, SESSION, TOOL_STREAM())
  assert.deepEqual(await drain(result), TOOL_STREAM())
})

test('dry run reports but does not rewrite', async () => {
  const { ctx, result } = run({ dryRun: true }, SESSION, RESIDUE_STREAM())
  const chunks = await drain(result)
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(ctx.warnings.length, 1)
  assert.match(ctx.warnings[0], /control-residue/)
})

test('auxiliary calls are left alone', async () => {
  const aux = { provider: 'test-provider', model: 'm', purpose: 'session-title', sessionId: 's-1' }
  const { result } = run({}, aux, RESIDUE_STREAM())
  assert.equal((await drain(result)).at(-1).reason.kind, 'stop')

  const noSession = { provider: 'test-provider', model: 'm' }
  const second = run({}, noSession, RESIDUE_STREAM())
  assert.equal((await drain(second.result)).at(-1).reason.kind, 'stop')
})

test('onlySessionRequests:false inspects every call', async () => {
  const { result } = run({ onlySessionRequests: false }, { provider: 'x', model: 'y' }, RESIDUE_STREAM())
  assert.equal((await drain(result)).at(-1).reason.kind, 'error')
})

test('a disabled plugin registers nothing', () => {
  const ctx = makeCtx()
  apply(ctx, { enabled: false })
  assert.equal(handlerOf(ctx), undefined)
})

test('stream errors propagate unchanged', async () => {
  async function* broken() {
    yield text('partial')
    throw new Error('transport died')
  }
  const { result } = run({}, SESSION, broken())
  await assert.rejects(() => drain(result), /transport died/)
})

test('garbage chunks do not break the stream', async () => {
  const junk = [null, 42, 'text', { type: 'unknown' }, { type: 'text-delta' }, text('ok'),
    { type: 'finish', reason: { kind: 'stop' } }]
  const { result } = run({}, SESSION, junk)
  const chunks = await drain(result)
  assert.deepEqual(chunks, junk, 'unknown chunks are forwarded as-is')
})

test('a stop with no content at all is treated as an empty response', async () => {
  const { result } = run({}, SESSION, [{ type: 'finish', reason: { kind: 'stop' } }])
  assert.equal((await drain(result)).at(-1).reason.failure.code, 'EMPTY_RESPONSE')
})

test('thinking-only replies are retried by default and spared when configured', async () => {
  const stream = () => [
    { type: 'reasoning-delta', index: 0, text: 'thinking...' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  assert.equal((await drain(run({}, SESSION, stream()).result)).at(-1).reason.kind, 'error')
  const spared = run({ treatReasoningOnlyAsDegenerate: false }, SESSION, stream())
  assert.equal((await drain(spared.result)).at(-1).reason.kind, 'stop')
})

test('truncated replies are not treated as empty', async () => {
  const stream = () => [
    text('half a sen'),
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ]
  const { result } = run({}, SESSION, stream())
  assert.equal((await drain(result)).at(-1).reason.kind, 'max-tokens')
})

test('a leaked tool call is retried instead of silently ending the turn', async () => {
  const leaked = () => [
    text('\n<\uFF5CDSML\uFF5C parameter name="a" string="true">1</\uFF5CDSML\uFF5C parameter>\n'),
    text('</\uFF5CDSML\uFF5C invoke>\n</\uFF5CDSML\uFF5C calls>'),
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { result } = run({}, SESSION, leaked())
  assert.equal((await drain(result)).at(-1).reason.kind, 'error')
})

test('analyze ignores streams that already ran tools', () => {
  const config = normalizeConfig({})
  assert.equal(analyze({ text: '', sawToolCall: true, sawReasoning: false }, config), null)
})

test('shouldInspect classifies requests', () => {
  const config = normalizeConfig({})
  assert.equal(shouldInspect(SESSION, config), true)
  assert.equal(shouldInspect({ purpose: 'compaction' }, config), false)
  assert.equal(shouldInspect(null, config), false)
})

test('bad extra patterns are ignored, not fatal', () => {
  const config = normalizeConfig({ extraStripPatterns: ['([', 'OK+'] })
  assert.equal(config.extraPatterns.length, 1)
})

test('guardStream is callable directly', async () => {
  const chunks = await drain(guardStream(RESIDUE_STREAM(), normalizeConfig({})))
  assert.equal(chunks.at(-1).reason.kind, 'error')
})
