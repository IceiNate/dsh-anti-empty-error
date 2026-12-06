import test from 'node:test'
import assert from 'node:assert/strict'

import { visibleLength, stripMarkers, detectLeakedToolCall } from '../lib/detect.js'

// Real residue captured from a live session.
const PURE = '\n</\uFF5CDSML\uFF5C invoke>\n</\uFF5CDSML\uFF5C calls>'
const PURE_DOUBLE = '\n</\uFF5C\uFF5CDSML\uFF5C\uFF5C invoke>\n</\uFF5C\uFF5CDSML\uFF5C\uFF5C calls>'
const LEAKED = '\n<\uFF5CDSML\uFF5C parameter name="m00774" string="true">m00774</\uFF5CDSML\uFF5C parameter>\n'
  + '<\uFF5CDSML\uFF5C parameter name="type" string="true">text</\uFF5CDSML\uFF5C parameter>\n'
  + '</\uFF5CDSML\uFF5C invoke>\n</\uFF5CDSML\uFF5C calls>'

test('a reply that is only control markers has no visible content', () => {
  assert.equal(visibleLength(PURE), 0)
  assert.equal(visibleLength(PURE_DOUBLE), 0)
})

test('a whitespace-only reply has no visible content', () => {
  assert.equal(visibleLength('\n\n  \t\n'), 0)
})

test('a normal reply is untouched', () => {
  const text = 'Tests pass: 42 assertions, 0 failures.'
  assert.equal(stripMarkers(text), text)
  assert.ok(visibleLength(text) > 0)
})

test('prose that quotes a marker still counts as content', () => {
  assert.ok(visibleLength('I saw `</\uFF5CDSML\uFF5C invoke>` in the log.') > 0)
  assert.ok(visibleLength('the reply ended with </\uFF5CDSML\uFF5C calls> and stopped') > 0)
})

test('generic special tokens are stripped', () => {
  assert.equal(stripMarkers('<|im_start|>  <|endoftext|>'), '  ')
})

test('tool-call xml leaked into text is detected', () => {
  const verdict = detectLeakedToolCall(LEAKED)
  assert.ok(verdict !== null)
  assert.equal(verdict.kind, 'leaked-tool-call')
})

test('pure residue alone is not a leaked tool call', () => {
  assert.equal(detectLeakedToolCall(PURE), null)
})

test('a reply ending in backticks is not a leaked tool call', () => {
  const text = 'Use this shape:\n\n```\n<parameter name="x">1</parameter>\n</\uFF5CDSML\uFF5C invoke>\n</\uFF5CDSML\uFF5C calls>\n```\n'
  assert.equal(detectLeakedToolCall(text), null)
})

test('a reply whose fragment is inline-quoted is not a leaked tool call', () => {
  const text = 'the model emitted `<parameter name="old_string">` and then\n</\uFF5CDSML\uFF5C invoke>\n</\uFF5CDSML\uFF5C calls>'
  assert.equal(detectLeakedToolCall(text), null)
})
