/**
 * Replay every recorded assistant message on this machine through the real
 * guard middleware, using the exact chunk stream the session log captured.
 *
 * This answers the only question that matters before installing:
 *   "how many normal replies would this rewrite?"
 *
 * Run:  node test/replay.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { guardStream, normalizeConfig } from '../lib/index.js'

const ROOT = process.env.SESSION_ROOT || path.join(process.env.USERPROFILE || '', '.dsh', 'sessions')
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const CONFIG = normalizeConfig({ debug: false })

function decodeZstdMulti(buf) {
  const frames = []
  let off = 0
  while (off < buf.length - 3) {
    if (buf[off] === 0x28 && buf[off + 1] === 0xb5 && buf[off + 2] === 0x2f && buf[off + 3] === 0xfd) {
      const next = buf.indexOf(MAGIC, off + 4)
      const end = next === -1 ? buf.length : next
      try { frames.push(zlib.zstdDecompressSync(buf.subarray(off, end))) } catch { /* skip a torn frame */ }
      off = end
    } else off++
  }
  return Buffer.concat(frames).toString('utf8')
}

function walk(dir, out = []) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.name === 'session.v4.jsonl.zstd') out.push(full)
  }
  return out
}

/** Rebuild the chunk sequence the adapter produced for one message. */
function chunksFrom(stream) {
  if (!Array.isArray(stream)) return null
  const chunks = []
  for (const entry of stream) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.type === 'chunk' && entry.chunk) chunks.push(entry.chunk)
    else if (entry.type === 'text-chunks' && Array.isArray(entry.texts)) {
      for (const t of entry.texts) chunks.push({ type: 'text-delta', index: entry.index ?? 0, text: t })
    } else if (entry.type === 'reasoning-chunks' && Array.isArray(entry.texts)) {
      for (const t of entry.texts) chunks.push({ type: 'reasoning-delta', index: entry.index ?? 0, text: t })
    }
  }
  return chunks.length > 0 ? chunks : null
}

async function judge(chunks) {
  const out = []
  for await (const chunk of guardStream(chunks, CONFIG)) out.push(chunk)
  const finish = out.findLast((c) => c && c.type === 'finish')
  return finish?.reason?.kind === 'error' ? finish.reason.failure.message : null
}

const stats = { files: 0, messages: 0, replayed: 0, noStream: 0, rewritten: 0 }
const residueKind = { pure: 0, leaked: 0 }
const suspicious = []

for (const file of walk(ROOT)) {
  stats.files++
  let text
  try { text = decodeZstdMulti(fs.readFileSync(file)) } catch { continue }
  for (const line of text.split('\n')) {
    if (!line.startsWith('{"type":"assistant/message"')) continue
    let record
    try { record = JSON.parse(line) } catch { continue }
    stats.messages++
    const chunks = chunksFrom(record.data?.stream)
    if (!chunks) { stats.noStream++; continue }
    stats.replayed++

    const verdict = await judge(chunks)
    if (!verdict) continue
    stats.rewritten++

    const body = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    const blocks = record.data?.message?.content ?? []
    const ranTool = blocks.some((b) => b?.type === 'tool-call' || b?.type === 'tool_use')
    const leaked = verdict.includes('tool call into the text channel')
    if (leaked) residueKind.leaked++
    else residueKind.pure++

    // Anything with real prose is worth a human look, even if we believe it.
    const visible = body.replace(/<\/?[\uFF5C|]{1,2}\s*DSML\s*[\uFF5C|]{1,2}[^>\n]*>/gu, '')
      .replace(/<\/?(?:invoke|parameter|function_calls|function_call|tool_calls|tool_call)\b[^>\n]*>/gu, '')
      .replace(/\s+/gu, '')
    if (ranTool || visible.length > 0) {
      suspicious.push({ sid: path.basename(path.dirname(file)), ranTool, visible: visible.length, leaked, body: body.slice(0, 300) })
    }
  }
}

console.log('--- corpus replay ---')
console.log(stats)
console.log('rewrite kinds:', residueKind)
console.log('\nreplies containing real prose after marker removal:', suspicious.length)
for (const s of suspicious.slice(0, 12)) {
  console.log(`\n[${s.sid.slice(0, 8)}] visible=${s.visible} ranTool=${s.ranTool} leaked=${s.leaked}`)
  console.log(JSON.stringify(s.body.slice(0, 260)))
}
