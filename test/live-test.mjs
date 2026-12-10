// Live end-to-end test: real codex (sol) + claude (fable) through the plugin path.
// Run with: node test/live-test.mjs
import { rmSync } from 'node:fs'
import { apply } from '../index.js'

const ROOT = '/tmp/dsh-council-live'
rmSync(ROOT, { recursive: true, force: true })

const registered = []
const ctx = {
  tools: { register: (d) => registered.push(d) },
  workingDirectory: { async ensure() { return process.cwd() } },
}
apply(ctx, {
  councilDir: ROOT,
  maxRounds: 3,
  doctors: [
    {
      name: 'sol',
      role: '验证 · codex',
      command: 'codex',
      args: ['exec', '--skip-git-repo-check', '-c', 'model="gpt-6.2-sol"', '-c', 'model_reasoning_effort="low"', '-o', '{lastMessage}', '{prompt}'],
      timeoutSeconds: 240,
    },
    {
      name: 'haiku',
      role: '验证 · claude',
      command: 'claude',
      args: ['-p', '--model', 'claude-haiku-4-5', '--effort', 'low', '{prompt}'],
      timeoutSeconds: 240,
    },
  ],
})
const tool = registered[0]

const exec = { agent: {}, signal: new AbortController().signal }
const t0 = Date.now()
const opened = await tool.execute(
  {
    action: 'open',
    topic: '用三句话回答：为什么分布式系统里的时钟同步很难？',
    context: '这是一次机制验证，不需要长文，三句话即可。',
    doctors: ['sol', 'haiku'],
  },
  exec,
)
const ms = Date.now() - t0
console.log(opened.text)
console.log(`\n=== live round took ${(ms / 1000).toFixed(1)}s ===`)
