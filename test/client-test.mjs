// Offline smoke test for dsh-council's browser half: loads client.js with a stub
// module loader, a stub React and a stub slots service, then checks that the
// inline council card registers under the `council` tool key and renders the
// call's time, topic, round, status and doctor rows from a recorded result.
import assert from 'node:assert/strict'

let captured
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      captured = entry
    },
  },
}
globalThis.document = {
  createElement: () => ({ dataset: {}, textContent: '' }),
  head: { appendChild() {} },
}

const noop = () => {}
// Hooks are stubbed per render: the card's first state (fold) renders open and
// its second (which doctor's statement is open) renders `sol`, so one render
// reaches both the body and a doctor's statement text.
let stateCursor = 0
// Hook call order inside CouncilCard: 0 open, 1 openDoc, 2 watch, 3 viewRound,
// 4 live feed data, 5 live feed stopped, 6 snapshot state, 7 now. Effects never
// run here, so tests that need a finished snapshot inject state 6 directly.
let stateOverrides = {}
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
  useEffect: noop,
  useMemo: (factory) => factory(),
  useState: (initial) => {
    const index = stateCursor++
    const value = typeof initial === 'function' ? initial() : initial
    if (index === 0) return [true, noop]
    if (index === 1) return ['sol', noop]
    if (index in stateOverrides) return [stateOverrides[index], noop]
    return [value, noop]
  },
}
const render = (props, overrides = {}) => {
  stateCursor = 0
  stateOverrides = overrides
  return textOf(CouncilCard(props))
}

const registrations = []
const slots = {
  register(options, component) {
    registrations.push({ ...options, component })
    return noop
  },
}
const ctx = {
  get: (name) => (name === 'slots' ? slots : undefined),
  effect: (fn) => {
    fn()
    return noop
  },
  slots: { inject: (_key, callback) => callback() },
}

const requireStub = (name) => {
  if (name === 'react') return fakeReact
  throw new Error(`unexpected module: ${name}`)
}

// client.js is a browser script: importing it only runs the loader call.
await import('../client.js')

// --- load the browser half -------------------------------------------------
assert.ok(captured, 'client.js registered a module factory')
assert.equal(captured.id, 'dsh-council', 'module id is the package name')
const plugin = captured.factory(requireStub)
assert.equal(plugin.name, 'dsh-council')
plugin.apply(ctx)

const keys = registrations.map((entry) => `${entry.name}:${entry.key ?? ''}`)
assert.deepEqual(keys, ['tool.call.toolview:council', 'plugins.bundle.config:dsh-council'], 'registers the inline card and the settings card')
const cardEntry = registrations[0]
const CouncilCard = cardEntry.component
assert.equal(typeof CouncilCard, 'function', 'card component is a function')
console.log('client registration OK')

// --- render a settled round call ------------------------------------------
const args = (fields) => ({ text: (key) => fields[key] ?? '' })
const resultBlock = (text, extra = {}) => ({
  kind: 'tool-result',
  callId: 'call-1',
  name: 'council',
  call: { name: 'council', argsRaw: '{}' },
  args: args({ action: 'round', id: 'cid-1' }),
  callTime: new Date(2026, 11, 10, 23, 28, 29).getTime(),
  time: Date.now(),
  content: [{ type: 'text', text }],
  isError: false,
  subCalls: [],
  ...extra,
})

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.children)
}


const settled = render({
  phase: 'result',
  sessionId: 'sess-test',
  block: resultBlock([
    '会诊 cid-1 · round · 第 2 轮 · open',
    '目录：/tmp/x',
    '',
    '── 第 2 轮 ──',
    '【sol】',
    '第 2 轮发言',
    '',
    '── 说明 ──',
    '第 2 轮已完成。继续 action:"round"。',
  ].join('\n')),
}, { 6: { id: 'cid-1', round: 2, data: null, failed: true } })
assert.ok(settled.includes('多方会诊 · 第 2 轮'), 'title names the round')
assert.ok(settled.includes('23:28:29'), 'title carries the send time')
assert.ok(settled.includes('会诊 cid-1'), 'footer carries the council id')
assert.ok(settled.includes('第 2 轮'), 'body names the round again')
assert.ok(settled.includes('完整会诊页'), 'footer links the detail page')
assert.ok(settled.includes('sol'), 'doctor row parsed from the tool result transcript')
assert.ok(settled.includes('第 2 轮发言'), 'opened doctor shows its statement')
assert.equal(settled.split('继续 action').length - 1, 1, 'the trailing note is shown once, never glued into the last statement')
console.log('settled round card OK')

// --- a failed call shows the failure badge --------------------------------
const failed = render({
  phase: 'result',
  sessionId: 'sess-test',
  block: resultBlock('council: invalid id "../x"', { isError: true }),
})
assert.ok(failed.includes('失败'), 'error badge rendered')
assert.ok(failed.includes('invalid id'), 'the tool error text stays visible')
console.log('error card OK')

// --- `show` renders the tool output as the folded detail -------------------
const shown = render({
  phase: 'result',
  sessionId: 'sess-test',
  block: {
    ...resultBlock('会诊 cid-1 · show · 第 2 轮 · open\n【sol】发言正文'),
    args: args({ action: 'show', id: 'cid-1' }),
  },
})
assert.ok(shown.includes('多方会诊 · 查看'), 'show title')
assert.ok(shown.includes('发言正文'), 'show body carries the tool output')
console.log('show card OK')

// --- a close result carries every round; round tabs let the user switch ---
const closed = render({
  phase: 'result',
  sessionId: 'sess-test',
  block: {
    ...resultBlock([
      '会诊 cid-1 · close · 第 2 轮 · closed',
      '目录：/tmp/x',
      '',
      '── 第 1 轮 ──',
      '【sol】',
      '第一轮发言',
      '',
      '── 第 2 轮 ──',
      '【sol】',
      '第二轮发言',
      '',
      '── 说明 ──',
      '已闭会。',
    ].join('\n')),
    args: args({ action: 'close', id: 'cid-1' }),
  },
}, { 6: { id: 'cid-1', round: 2, data: null, failed: true } })
assert.ok(closed.includes('第 1 轮'), 'round tab for round 1')
assert.ok(closed.includes('第 2 轮'), 'round tab for round 2')
assert.ok(closed.includes('第二轮发言'), 'the call round statement is shown')
console.log('round tabs OK')

// --- snapshot path: statement and thinking stream both visible ------------
const snapshotData = {
  ok: true,
  id: 'cid-1',
  topic: '快照议题',
  status: 'open',
  roundSummaries: [
    { round: 1, startedAt: '', finishedAt: '', doctorCount: 2 },
    { round: 2, startedAt: '', finishedAt: '', doctorCount: 2 },
  ],
  rounds: [
    {
      round: 2,
      startedAt: '',
      finishedAt: '',
      messages: [
        { name: 'sol', role: '外部评审', status: 'done', durationMs: 1200, text: '快照里的发言', reasoning: '快照里的思考流', reasoningTruncated: false },
      ],
    },
  ],
}
const fromSnapshot = render({
  phase: 'result',
  sessionId: 'sess-test',
  block: {
    ...resultBlock('会诊 cid-1 · round · 第 2 轮 · open\n目录：/tmp/x\n\n── 说明 ──\n已完成。'),
    args: args({ action: 'round', id: 'cid-1' }),
  },
}, { 6: { id: 'cid-1', round: 2, data: snapshotData, failed: false } })
assert.ok(fromSnapshot.includes('快照里的发言'), 'statement from the host snapshot')
assert.ok(fromSnapshot.includes('快照里的思考流'), 'thinking stream stays beside the statement')
assert.ok(fromSnapshot.includes('思考流'), 'thinking block has its own label')
assert.ok(fromSnapshot.includes('第 1 轮') && fromSnapshot.includes('第 2 轮'), 'round tabs come from roundSummaries')
console.log('snapshot card OK')

// --- an async call that returned at once must not read as "done" ----------
const asyncCall = render({
  phase: 'result',
  sessionId: 'sess-test',
  block: {
    ...resultBlock('会诊 cid-3 · open · 第 1 轮 · open\n目录：/tmp/x\n\n── 说明 ──\n已在后台开始第 1 轮。'),
    callTime: Date.now() - 20,
    time: Date.now(),
  },
})
assert.ok(asyncCall.includes('已提交 · 后台进行'), 'async call reads as submitted, not finished')
assert.ok(!asyncCall.includes('完成 · 0.0s'), 'async call never shows a zero duration as completion')
console.log('async card OK')

// --- a preparing call renders without arguments ---------------------------
const preparing = render({
  phase: 'preparing',
  sessionId: 'sess-test',
  block: { callId: 'call-3', name: 'council', turn: 1, step: 1, time: Date.now(), subCalls: [], args: args({}) },
})
assert.ok(preparing.includes('多方会诊'), 'preparing title')
assert.ok(preparing.includes('准备中'), 'preparing badge')
console.log('preparing card OK')

console.log('\nCLIENT TESTS PASSED')
