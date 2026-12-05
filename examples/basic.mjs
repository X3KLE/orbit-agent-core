// A minimal terminal agent: asks before edits and commands, prints the reply, offers undo.
//   npm run build && node examples/basic.mjs "add a --version flag to cli.js" [workspace]
import readline from 'node:readline/promises'
import { AgentRuntime, anthropic } from '../dist/index.js'

const [task = 'Summarize this project in three bullet points.', workspace = process.cwd()] = process.argv.slice(2)
const rl = readline.createInterface({ input: process.stdin, output: process.stdout })

const rt = new AgentRuntime({
  model: anthropic({ model: 'claude-opus-5-5' }),
  workspace,
  policy: { mode: 'ask', allowCommands: ['git status', 'git diff*', 'npm test'] },
  async approve({ call, reason }) {
    const a = await rl.question(`\n${call.name} ${JSON.stringify(call.args).slice(0, 200)}\n${reason} Allow? [y/N/a(lways)] `)
    return a === 'a' ? 'always' : a.toLowerCase() === 'y' ? 'allow' : 'deny'
  }
})

const turn = rt.run(task)
process.on('SIGINT', () => turn.stop())
for await (const ev of turn) {
  if (ev.type === 'text' && ev.agent === 'main') process.stdout.write(ev.text)
  else if (ev.type === 'tool_call') console.log(`\n[${ev.agent}] ${ev.call.name}`)
  else if (ev.type === 'error') console.error(`\n${ev.error}`)
}
const result = await turn.result
console.log(`\n\n${result.stopReason} · ${result.usage.input + result.usage.output} tokens · ${result.changedFiles.length} file(s) changed`)

if (result.changedFiles.length && (await rl.question('Undo this turn? [y/N] ')).toLowerCase() === 'y') {
  const r = await rt.undoLast()
  console.log(`Restored ${r.restored.length} file(s)${r.conflicts.length ? `, ${r.conflicts.length} conflict(s) left alone` : ''}.`)
}
rl.close()
await rt.close()
