/**
 * Pure detection logic for dsh-anti-empty-error.
 *
 * Nothing here touches the harness: it only answers one question —
 * "did this model response carry any visible content, or only the control
 * markers of a tool call that never became a tool call?"
 *
 * @module dsh-anti-empty-error/detect
 */

/** Full-width vertical bar used by the leaked DeepSeek tool-call markers. */
const BAR = '\uFF5C'

/**
 * Markers a model emits when it tries to call a tool but the call is
 * serialized into the text channel instead of the tool-call channel.
 * Every pattern is global and stateless-safe for `String#replace`.
 */
export const BUILTIN_STRIP_PATTERNS = [
  // </｜DSML｜ invoke>, <｜｜DSML｜｜parameter name="x">, <｜DSML｜parameter>
  /<\/?[\uFF5C|]{1,2}\s*DSML\s*[\uFF5C|]{1,2}[^>\n]*>/gu,
  // generic special tokens: <|im_start|>, <|endoftext|>, <|tool▁calls▁begin|>
  /<\|[^|>\n]{0,40}\|>/gu,
  // tool-call XML from other model families, with or without the DSML prefix
  /<\/?(?:invoke|parameter|function_calls|function_call|tool_calls|tool_call|antml:invoke|antml:parameter)\b[^>\n]*>/gu,
]

const CLOSE_INVOKE = /^<\/[\uFF5C|]{1,2}\s*DSML\s*[\uFF5C|]{1,2}\s*invoke>$/u
const CLOSE_CALLS = /^<\/[\uFF5C|]{1,2}\s*DSML\s*[\uFF5C|]{1,2}\s*calls>$/u
const OPEN_FRAGMENT_SRC = '<parameter\\s+name\\s*=|\\n?<[\\uFF5C|]{1,2}\\s*DSML\\s*[\\uFF5C|]{1,2}\\s*(?:invoke|parameter)\\b'

/**
 * Remove control markers from a response body.
 * @param text - raw assistant text.
 * @param extra - caller-supplied additional patterns (must be global regexes).
 * @returns the text with model control markers deleted.
 */
export function stripMarkers(text, extra = []) {
  let out = String(text ?? '')
  for (const pattern of BUILTIN_STRIP_PATTERNS) out = out.replace(pattern, '')
  for (const pattern of extra) {
    try { out = out.replace(pattern, '') } catch { /* a bad user pattern must not break the guard */ }
  }
  return out
}

/**
 * Count the non-whitespace characters that survive marker removal.
 * @param text - raw assistant text.
 * @param extra - caller-supplied additional patterns.
 * @returns visible character count (0 means the response carried no content).
 */
export function visibleLength(text, extra = []) {
  return stripMarkers(text, extra).replace(/\s+/gu, '').length
}

/**
 * True when `index` falls inside an inline code span or a fenced block.
 * Quoted markers inside code are documentation, not a broken generation.
 */
function isInsideCode(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1
  const ticks = (text.slice(lineStart, index).match(/`/gu) ?? []).length
  if (ticks % 2 === 1) return true
  const fences = (text.slice(0, index).match(/```/gu) ?? []).length
  return fences % 2 === 1
}

/**
 * Detect a tool call that leaked into the text channel.
 *
 * The signature is narrow on purpose: the response must END with the closing
 * `invoke` + `calls` markers on their own lines, and must contain an opening
 * `<parameter name=...>` / DSML fragment that is not quoted inside code.
 * @param text - raw assistant text.
 * @returns a verdict object when a leaked tool call is detected, else `null`.
 */
export function detectLeakedToolCall(text) {
  const body = String(text ?? '')
  if (!body.includes(BAR)) return null

  const lines = body.split('\n').map((line) => line.trim()).filter(Boolean)
  if (lines.length < 2) return null
  const last = lines[lines.length - 1]
  const prev = lines[lines.length - 2]
  if (!CLOSE_CALLS.test(last) || !CLOSE_INVOKE.test(prev)) return null

  const re = new RegExp(OPEN_FRAGMENT_SRC, 'gu')
  let match
  while ((match = re.exec(body)) !== null) {
    if (!isInsideCode(body, match.index)) {
      return { kind: 'leaked-tool-call', at: match.index }
    }
    if (match.index === re.lastIndex) re.lastIndex++
  }
  return null
}
