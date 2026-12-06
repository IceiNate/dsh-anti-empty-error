// Which sessions get rewritten, and does a given conversation trip the guard?
// Usage: node test/which.cjs [sessionsDir]
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const { analyze, normalizeConfig } = require('../lib/index.js')

const DIR = process.argv[2]
  || process.env.DSH_SESSIONS_DIR
  || path.join(os.homedir(), '.dsh', 'sessions')
const config = normalizeConfig({})
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function decompress(buffer) {
  let offset = 0
  const offsets = []
  while (offset < buffer.length - 4) {
    const at = buffer.indexOf(MAGIC, offset)
    if (at < 0) break
    offsets.push(at)
    offset = at + 4
  }
  offsets.push(buffer.length)
  let text = ''
  for (let i = 0; i < offsets.length - 1; i++) {
    const frame = buffer.subarray(offsets[i], offsets[i + 1])
    try { text += zlib.zstdDecompressSync(frame).toString('utf8') } catch {}
  }
  return text
}

const bySession = new Map()
for (const entry of fs.readdirSync(DIR, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const file = path.join(DIR, entry.name, 'session.v4.jsonl.zstd')
  if (!fs.existsSync(file)) continue
  const text = decompress(fs.readFileSync(file))
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let record
    try { record = JSON.parse(line) } catch { continue }
    if (record.type !== 'assistant/message') continue
    const content = record.data?.message?.content
    if (!Array.isArray(content)) continue
    const calls = record.data?.message?.toolCalls ?? record.data?.toolCalls
    const state = { text: '', bytes: 0, sawToolCall: Array.isArray(calls) && calls.length > 0, sawReasoning: false }
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') { state.text += block.text; state.bytes += block.text.length }
      if (block?.type === 'reasoning') state.sawReasoning = true
      if (block?.type === 'tool-call' || block?.type === 'tool_use') state.sawToolCall = true
    }
    const verdict = analyze(state, config)
    if (verdict) {
      const list = bySession.get(entry.name) || []
      list.push({ kind: verdict.kind, prefix: entry.name.slice(8, 16), chars: state.text.length })
      bySession.set(entry.name, list)
    }
  }
}

const rows = [...bySession.entries()].sort((a, b) => b[1].length - a[1].length)
for (const [session, list] of rows) {
  const kinds = list.reduce((acc, r) => { acc[r.kind] = (acc[r.kind] || 0) + 1; return acc }, {})
  console.log(session.slice(8, 26).padEnd(20), String(list.length).padStart(3), JSON.stringify(kinds))
}
console.log('---')
console.log('sessions with rewrites:', rows.length)
if (process.env.DSH_SESSION_ID) {
  const current = rows.find(([s]) => s.includes(process.env.DSH_SESSION_ID))
  console.log(`session ${process.env.DSH_SESSION_ID} rewrites:`, current ? current[1].length : 0)
}
