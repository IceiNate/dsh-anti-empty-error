// End-to-end: replay the exact chunks of a reply that ended a real turn with nothing.
const { guardStream, normalizeConfig } = require('../lib/index.js')

const config = normalizeConfig({ debug: false })

const residue = '\n</｜DSML｜ invoke>\n</｜DSML｜ calls>'
const chunks = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: residue },
  { type: 'block-end', index: 0, block: { type: 'text', text: residue } },
  { type: 'usage', usage: { inputTokens: 524, outputTokens: 43 } },
  { type: 'finish', reason: { kind: 'stop' } },
]

const healthy = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: 'The parser drops the trailing frame.' },
  { type: 'block-end', index: 0, block: { type: 'text', text: 'The parser drops the trailing frame.' } },
  { type: 'finish', reason: { kind: 'stop' } },
]

async function run(label, input) {
  const out = []
  for await (const chunk of guardStream(input[Symbol.iterator](), config)) out.push(chunk)
  const finish = out.filter((c) => c.type === 'finish').pop()
  console.log(`${label}\n  finish: ${JSON.stringify(finish.reason)}\n  chunks: ${out.length}`)
}

;(async () => {
  await run('recorded residue reply:', chunks)
  await run('healthy reply:', healthy)
})()
