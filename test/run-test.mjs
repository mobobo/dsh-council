// Offline smoke test for dsh-council: mocks the Cordis context, checks
// registration, concurrent execution, timeout handling, round history and files.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apply } from '../index.js'

const ROOT = '/tmp/dsh-council-test'
rmSync(ROOT, { recursive: true, force: true })
process.env.DSH_COUNCIL_CONFIG = join(ROOT, 'config.json')

const registered = []
const routes = []
const webServer = {
  register(route) {
    routes.push(route)
    return () => {}
  },
}
const ctx = {
  tools: {
    register(definition) {
      registered.push(definition)
    },
  },
  workingDirectory: {
    async ensure() {
      return process.cwd()
    },
  },
  inject(deps, callback) {
    callback({
      get(name) {
        return name === 'webServer' ? webServer : undefined
      },
      effect(fn) {
        return fn()
      },
    })
  },
}

// echo-a reads the prompt from stdin; echo-b sleeps to prove concurrency;
// slow never answers in time, proving per-doctor timeout isolation.
apply(ctx, {
  councilDir: ROOT,
  maxRounds: 3,
  doctors: [
    {
      name: 'echo-a',
      role: '回声 A',
      command: 'bash',
      args: ['-c', 'printf "A received:\n%s\n" "$(cat)"'],
      timeoutSeconds: 5,
    },
    {
      name: 'echo-b',
      role: '回声 B',
      command: 'bash',
      args: ['-c', 'sleep 1; printf "B received %s bytes\n" "$(cat | wc -c)"'],
      timeoutSeconds: 5,
    },
    {
      name: 'slow',
      role: '慢医生',
      command: 'bash',
      args: ['-c', 'sleep 10'],
      timeoutSeconds: 0.3,
    },
  ],
})

assert.equal(registered.length, 1, 'one tool registered')
const tool = registered[0]
assert.equal(tool.name, 'council')
assert.equal(tool.parameters.type, 'object')
assert.deepEqual(tool.parameters.required, ['action'])
assert.ok(tool.output && typeof tool.output.render === 'function')
assert.equal(routes.length, 6, 'live/json/detail/config/settings/snapshot routes registered')
assert.ok(routes.some((r) => r.path === '/dsh-council/live'), 'html route path')
assert.ok(routes.some((r) => r.path === '/dsh-council/live.json'), 'json route path')
assert.ok(routes.some((r) => r.path === '/dsh-council/council.json'), 'snapshot route path')
assert.ok(routes.some((r) => r.path === '/dsh-council/council'), 'detail route path')
assert.ok(routes.some((r) => r.path === '/dsh-council/config'), 'config route path')
assert.ok(routes.some((r) => r.path === '/dsh-council/settings'), 'settings page route path')
console.log('registration OK')

// Call one registered GET route the way the web server does, and parse its JSON.
async function callJsonRoute(path, query) {
  const route = routes.find((r) => r.path === path)
  assert.ok(route, `${path} route registered`)
  const res = {
    status: 0,
    body: '',
    writeHead(code) {
      this.status = code
    },
    end(body) {
      this.body = body
    },
  }
  await route.handler({ method: 'GET', url: `${path}?${query}` }, res)
  return { status: res.status, body: JSON.parse(res.body) }
}

const deferred = []
const exec = {
  agent: { session: { id: 'sess-test' } },
  signal: new AbortController().signal,
  deferContext: (context) => deferred.push(context),
}

// --- open (round 1) -------------------------------------------------------
const t0 = Date.now()
const opened = await tool.execute(
  {
    action: 'open',
    topic: '测试议题：并发与多轮',
    context: '背景：验证会诊机制。',
    doctors: ['echo-a', 'echo-b', 'slow'],
  },
  exec,
)
const openMs = Date.now() - t0
assert.ok(openMs < 8000, `open finished (${openMs}ms)`)
assert.ok(opened.text.includes('多方会诊') || opened.text.includes('会诊'), 'rendered header')
assert.ok(opened.text.includes('A received:'), 'echo-a text captured')
assert.ok(opened.text.includes('超时'), 'slow doctor timeout recorded')
assert.ok(opened.text.includes('B received'), 'echo-b text captured')
assert.ok(opened.text.includes('【会诊规则】'), 'round 1 carries the persistent rules')
assert.ok(opened.text.includes('【发言预算】'), 'round 1 announces the budget')
assert.ok(opened.text.includes('8000 字以内'), 'round 1 announces statement cap')
assert.ok(opened.text.includes('60000 字'), 'round 1 announces history budget')
assert.ok(opened.text.includes('只发表你自己的意见、看法和分析结果'), 'round 1 rules forbid speaking for others')
assert.ok(opened.text.includes('测试议题：并发与多轮'), 'round 1 carries the topic')
assert.ok(opened.text.includes('── 说明 ──'), 'the closing note is fenced off from the statements')
console.log(`open OK (${openMs}ms, concurrent: ${openMs < 2500 ? 'yes' : 'NO'})`)

const id = /会诊 (\S+) · open/.exec(opened.text)?.[1]
assert.ok(id, 'council id parsed from render')

const dir = join(ROOT, id)
assert.ok(existsSync(join(dir, 'meta.json')), 'meta.json written')
const openedMeta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))
assert.equal(openedMeta.sessionId, 'sess-test', 'council records the initiating session')
assert.ok(existsSync(join(dir, 'rounds', '1.json')), 'rounds/1.json written')
// 运行中已完成的发言要即时写进 progress/live，不能等整轮结束
const progress = JSON.parse(readFileSync(join(dir, 'progress.json'), 'utf8'))
const progressA = progress.doctors.find((d) => d.name === 'echo-a')
assert.ok(progressA && progressA.status === 'done', 'progress.json has the finished doctor')
assert.ok(typeof progressA.text === 'string' && progressA.text.includes('A received:'), 'progress.json carries the finished statement')
const progressSlow = progress.doctors.find((d) => d.name === 'slow')
assert.ok(progressSlow && progressSlow.status === 'error' && !progressSlow.text, 'failed doctor keeps error without text')
const transcript = readFileSync(join(dir, 'transcript.md'), 'utf8')
assert.ok(transcript.includes('第 1 轮'), 'transcript has round 1')
assert.ok(transcript.includes('echo-a'), 'transcript has doctor name')
console.log('files OK')

// --- clean context by default: no utterance injection ----------------------
assert.equal(deferred.length, 0, 'no context injection by default (clean council context)')
assert.ok(opened.text.includes('尽可能找出其他专家的问题点'), 'rule 6 present in round 1')
console.log('clean context OK')

// --- round 2: history must reach the doctors ------------------------------
const second = await tool.execute(
  { action: 'round', id, focus: '请重点回应 echo-b 的观点' },
  exec,
)
assert.ok(second.text.includes('第 2 轮'), 'round 2 header')
const round2 = JSON.parse(readFileSync(join(dir, 'rounds', '2.json'), 'utf8'))
const echoA = round2.messages.find((m) => m.name === 'echo-a')
assert.ok(echoA && echoA.text.includes('【第 1 轮发言包】'), 'round 2 receives the round-1 bundle')
assert.ok(echoA && echoA.text.includes('◆ echo-a'), 'bundle labels every speaker')
assert.ok(echoA.text.includes('请重点回应 echo-b 的观点'), 'focus injected into round 2')
assert.ok(echoA.text.includes('【会诊规则】'), 'round 2 still carries the rules')
assert.ok(echoA.text.includes('【发言预算】'), 'round 2 still announces the budget')
assert.ok(echoA.text.includes('测试议题：并发与多轮'), 'round 2 still carries the topic')
console.log('round 2 history + focus OK')

// --- snapshot JSON: the inline card's detail source -----------------------
const snapshot = await callJsonRoute('/dsh-council/council.json', `id=${encodeURIComponent(id)}`)
assert.equal(snapshot.status, 200, 'snapshot route answers')
assert.equal(snapshot.body.ok, true, 'snapshot reports ok')
assert.equal(snapshot.body.id, id, 'snapshot carries the council id')
assert.equal(snapshot.body.topic, '测试议题：并发与多轮', 'snapshot carries the topic')
assert.equal(snapshot.body.sessionId, 'sess-test', 'snapshot carries the initiating session')
assert.ok(snapshot.body.roundCount >= 2, 'snapshot reports the round count')
assert.ok(Array.isArray(snapshot.body.rounds) && snapshot.body.rounds.length >= 2, 'snapshot carries round records')
assert.ok(Array.isArray(snapshot.body.roundSummaries) && snapshot.body.roundSummaries.length >= 2, 'snapshot carries the round index')
assert.ok(snapshot.body.roundSummaries.some((row) => row.round === 1 && row.doctorCount === 3), 'round index lists every round')
const snapshotRound1 = snapshot.body.rounds.find((round) => round.round === 1)
assert.ok(snapshotRound1, 'snapshot carries round 1')
assert.ok(
  snapshotRound1.messages.some((message) => message.name === 'echo-a' && message.text.includes('A received:')),
  'snapshot carries the statements',
)
assert.ok(
  snapshotRound1.messages.some((message) => message.status === 'error' && typeof message.error === 'string'),
  'snapshot marks the timed-out doctor as an error',
)
const oneRound = await callJsonRoute('/dsh-council/council.json', `id=${encodeURIComponent(id)}&round=1`)
assert.equal(oneRound.status, 200, 'round filter answers')
assert.equal(oneRound.body.rounds.length, 1, 'round filter returns exactly the asked round')
assert.equal(oneRound.body.rounds[0].round, 1, 'round filter keeps the right round')
assert.ok(oneRound.body.roundCount >= 2, 'round filter still reports the total round count')
const missingSnapshot = await callJsonRoute('/dsh-council/council.json', 'id=20990101-000000-nope')
assert.equal(missingSnapshot.status, 404, 'unknown council answers 404')
assert.equal(missingSnapshot.body.ok, false, 'unknown council reports ok:false')
const unsafeSnapshot = await callJsonRoute('/dsh-council/council.json', 'id=..%2Fetc')
assert.equal(unsafeSnapshot.status, 400, 'unsafe council id rejected')
console.log('snapshot JSON OK')

// --- maxRounds guard ------------------------------------------------------
const third = await tool.execute({ action: 'round', id }, exec)
assert.ok(third.text.includes('第 3 轮'), 'round 3 runs')
assert.ok(third.text.includes('当时为什么这么设计'), 'convergence template asks for the original design rationale')
assert.ok(third.text.includes('反驳回去'), 'convergence template allows refuting an unfair criticism')
await assert.rejects(() => tool.execute({ action: 'round', id }, exec), /maxRounds/, 'round 4 rejected by maxRounds')
console.log('maxRounds guard OK')

// --- show -----------------------------------------------------------------
const shown = await tool.execute({ action: 'show', id }, exec)
assert.ok(shown.text.includes('第 3 轮'), 'show returns all rounds')
console.log('show OK')

// --- close ----------------------------------------------------------------
const closed = await tool.execute({ action: 'close', id }, exec)
assert.ok(closed.text.includes('已闭卷'), 'close note')
assert.ok(existsSync(join(dir, 'summary.md')), 'summary.md written')
const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))
assert.equal(meta.status, 'closed')
assert.equal(meta.rounds, 3)
await assert.rejects(() => tool.execute({ action: 'round', id }, exec), /closed/, 'round after close rejected')
console.log('close OK')

// --- unknown action -------------------------------------------------------
await assert.rejects(() => tool.execute({ action: 'nope' }, exec), /unknown action/)
console.log('unknown action OK')

// --- ad-hoc roster: override by name + add a new doctor --------------------
const rosterOpened = await tool.execute(
  {
    action: 'open',
    topic: '临时组阁测试',
    roster: [
      { name: 'echo-a', role: '改过角色的回声', timeoutSeconds: 8 },
      { name: 'guest', role: '新来的评审', command: 'bash', args: ['-c', 'printf "guest says: %s\\n" "$(cat | head -c 60)"'], timeoutSeconds: 5 },
    ],
  },
  exec,
)
assert.ok(rosterOpened.text.includes('guest says:'), 'roster-added doctor runs')
assert.ok(rosterOpened.text.includes('echo-a'), 'roster overridden doctor runs')
const rosterId = /会诊 (\S+) · open/.exec(rosterOpened.text)?.[1]
assert.ok(rosterId, 'roster council id parsed')
const rosterMeta = JSON.parse(readFileSync(join(ROOT, rosterId, 'meta.json'), 'utf8'))
const overridden = rosterMeta.doctors.find((d) => d.name === 'echo-a')
assert.equal(overridden.role, '改过角色的回声', 'roster role override wins')
assert.equal(overridden.command, 'bash', 'roster inherits configured command')
assert.equal(overridden.timeoutSeconds, 8, 'roster timeout override wins')
assert.ok(rosterMeta.doctors.some((d) => d.name === 'guest' && d.command === 'bash'), 'roster new doctor frozen into meta')
const rosterSecond = await tool.execute({ action: 'round', id: rosterId }, exec)
assert.ok(rosterSecond.text.includes('guest says:'), 'round 2 reuses the ad-hoc roster')
console.log('ad-hoc roster OK')

// --- relay: forward one side's statement to the others --------------------
const relayOpened = await tool.execute(
  {
    action: 'open',
    topic: '逐方传话测试',
    roster: [
      { name: 'echo-a', role: '回声 A', command: 'bash', args: ['-c', 'cat'], timeoutSeconds: 5 },
      { name: 'echo-b', role: '回声 B', command: 'bash', args: ['-c', 'cat'], timeoutSeconds: 5 },
    ],
  },
  exec,
)
const relayId = /会诊 (\S+) · open/.exec(relayOpened.text)?.[1]
assert.ok(relayId, 'relay council id parsed')

const relayed = await tool.execute({ action: 'relay', id: relayId, from: 'echo-a' }, exec)
assert.ok(relayed.text.includes('已把 echo-a'), 'relay note names the sender')
const relayRound2 = JSON.parse(readFileSync(join(ROOT, relayId, 'rounds', '2.json'), 'utf8'))
assert.equal(relayRound2.relayedFrom, 'echo-a', 'relayedFrom recorded')
assert.equal(relayRound2.relayedTurn, 1, 'relayedTurn recorded')
assert.ok(!relayRound2.messages.some((m) => m.name === 'echo-a'), 'sender is not asked to answer itself')
const echoBRelay = relayRound2.messages.find((m) => m.name === 'echo-b')
assert.ok(echoBRelay.text.includes('来自 echo-a · 第 1 轮'), 'receiver prompt carries the forwarded statement')
assert.ok(echoBRelay.text.includes('【会诊规则】'), 'relay prompt still carries the rules')
assert.ok(echoBRelay.text.includes('逐方传话测试'), 'relay prompt still carries the topic')

const relayed2 = await tool.execute({ action: 'relay', id: relayId, from: 'echo-b', to: ['echo-a'] }, exec)
assert.ok(relayed2.text.includes('已把 echo-b'), 'second relay names echo-b')
const relayRound3 = JSON.parse(readFileSync(join(ROOT, relayId, 'rounds', '3.json'), 'utf8'))
assert.equal(relayRound3.messages.length, 1, 'to-limits receivers')
assert.equal(relayRound3.messages[0].name, 'echo-a', 'only echo-a received the relay')
assert.ok(relayRound3.messages[0].text.includes('来自 echo-b · 第 2 轮'), 'relay can forward a relay-generated statement')

await assert.rejects(() => tool.execute({ action: 'relay', id: relayId, from: 'echo-a' }, exec), /maxRounds/, 'relay respects maxRounds')
await assert.rejects(() => tool.execute({ action: 'relay', id: relayId, from: 'nobody' }, exec), /unknown doctor/, 'unknown sender rejected')
console.log('relay OK')

// --- optional response: a doctor may abstain ---------------------------------
assert.ok(opened.text.includes('不必每轮都回应'), 'rule 5 present in round 1')
const skipOpened = await tool.execute(
  {
    action: 'open',
    topic: '弃权测试',
    roster: [
      { name: 'talker', role: '会发言的', command: 'bash', args: ['-c', 'printf "talker: 我有意见\\n"'], timeoutSeconds: 5 },
      { name: 'quiet', role: '会弃权的', command: 'bash', args: ['-c', 'printf "（不回应：本轮没有需要我补充的判断）\\n"'], timeoutSeconds: 5 },
    ],
  },
  exec,
)
const skipId = /会诊 (\S+) · open/.exec(skipOpened.text)?.[1]
const skipRound = JSON.parse(readFileSync(join(ROOT, skipId, 'rounds', '1.json'), 'utf8'))
const quiet = skipRound.messages.find((m) => m.name === 'quiet')
assert.equal(quiet.skipped, true, 'abstention recorded as skipped')
assert.equal(quiet.error, undefined, 'abstention is not an error')
assert.ok(skipOpened.text.includes('quiet · 弃权'), 'render labels the abstention')
assert.ok(skipRound.messages.find((m) => m.name === 'talker').skipped === undefined, 'a normal reply is not skipped')
console.log('optional response OK')

// --- live panel --------------------------------------------------------------
const liveRoute = routes.find((r) => r.path === '/dsh-council/live')
const jsonRoute = routes.find((r) => r.path === '/dsh-council/live.json')
const makeRes = () => {
  const res = { code: 0, headers: {}, body: '' }
  res.writeHead = (code, headers) => { res.code = code; res.headers = headers }
  res.end = (body) => { res.body = body }
  return res
}
const htmlRes = makeRes()
await liveRoute.handler({ method: 'GET' }, htmlRes)
assert.equal(htmlRes.code, 200, 'live html status 200')
assert.ok(htmlRes.body.includes('多方会诊'), 'live html title')
assert.ok(htmlRes.body.includes('进行中'), 'live html sections')
assert.ok(htmlRes.body.includes('弃权测试'), 'live html recent councils from disk')
const jsonRes = makeRes()
await jsonRoute.handler({ method: 'GET', url: '/dsh-council/live.json?session=sess-test' }, jsonRes)
const liveData = JSON.parse(jsonRes.body)
assert.equal(liveData.session, 'sess-test', 'live json echoes the session filter')
assert.ok(Array.isArray(liveData.live), 'live json has live array')
assert.ok(Array.isArray(liveData.recent) && liveData.recent.length >= 2, 'live json has recent councils')
const otherRes = makeRes()
await jsonRoute.handler({ method: 'GET', url: '/dsh-council/live.json?session=another-session' }, otherRes)
const otherData = JSON.parse(otherRes.body)
assert.equal(otherData.recent.length, 0, 'another session sees no councils')
const allRes = makeRes()
await jsonRoute.handler({ method: 'GET', url: '/dsh-council/live.json' }, allRes)
const allData = JSON.parse(allRes.body)
assert.ok(allData.recent.length >= 2, 'no filter returns all councils')
const noPost = makeRes()
await liveRoute.handler({ method: 'POST' }, noPost)
assert.equal(noPost.code, 405, 'live route rejects POST')
console.log('live panel OK')

// --- council history detail page -------------------------------------------
assert.ok(htmlRes.body.includes('/dsh-council/council?id='), 'live page links to history detail')
const detailRoute = routes.find((r) => r.path === '/dsh-council/council')
const detailRes = makeRes()
await detailRoute.handler({ method: 'GET', url: `/dsh-council/council?id=${encodeURIComponent(skipId)}` }, detailRes)
assert.equal(detailRes.code, 200, 'detail page status 200')
assert.ok(detailRes.body.includes('弃权测试'), 'detail page shows the topic')
assert.ok(detailRes.body.includes('第 1 轮'), 'detail page shows rounds')
assert.ok(detailRes.body.includes('talker'), 'detail page shows doctors')
const badId = makeRes()
await detailRoute.handler({ method: 'GET', url: '/dsh-council/council?id=../etc/passwd' }, badId)
assert.equal(badId.code, 400, 'bad id rejected')
const missing = makeRes()
await detailRoute.handler({ method: 'GET', url: '/dsh-council/council?id=no-such-council' }, missing)
assert.equal(missing.code, 404, 'missing council 404')
console.log('history detail OK')

// --- opt-in injection (injectUtterances: true) ------------------------------
const registered2 = []
const deferred2 = []
const ctx2 = {
  tools: { register: (definition) => registered2.push(definition) },
  workingDirectory: { async ensure() { return process.cwd() } },
  inject(deps, callback) {
    callback({ get: () => undefined, effect: (fn) => fn() })
  },
}
apply(ctx2, {
  councilDir: ROOT + '-inject',
  maxRounds: 2,
  injectUtterances: true,
  doctors: [
    { name: 'echo-a', role: '回声 A', command: 'bash', args: ['-c', 'printf "A\\n"'], timeoutSeconds: 5 },
  ],
})
const tool2 = registered2[0]
const exec2 = {
  agent: { session: { id: 'sess-inject' } },
  signal: new AbortController().signal,
  deferContext: (context) => deferred2.push(context),
}
await tool2.execute({ action: 'open', topic: '注入开关测试', doctors: ['echo-a'] }, exec2)
assert.equal(deferred2.length, 1, 'opt-in injection emits one context message per doctor')
assert.equal(deferred2[0].source.kind, 'council-speaker', 'opt-in source kind')
assert.ok(deferred2[0].content[0].text.includes('【会诊发言 · 第 1 轮 · echo-a】'), 'opt-in label')
rmSync(ROOT + '-inject', { recursive: true, force: true })
console.log('opt-in injection OK')

// --- stream-json reasoning capture -----------------------------------------
const streamFixture = '/tmp/council-stream-fixture.jsonl'
writeFileSync(
  streamFixture,
  [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '先检查前提' }, { type: 'text', text: '部分回答' }] } }),
    JSON.stringify({ type: 'result', result: '最终回答' }),
  ].join('\n') + '\n',
)
const reasonOpen = await tool.execute(
  {
    action: 'open',
    topic: '思考流捕获测试',
    roster: [
      { name: 'reasoner', role: '会思考的', command: 'bash', args: ['-c', `cat ${streamFixture}`, '--output-format', 'stream-json'], timeoutSeconds: 5 },
    ],
  },
  exec,
)
const reasonId = /会诊 (\S+) · open/.exec(reasonOpen.text)?.[1]
const reasonRound = JSON.parse(readFileSync(join(ROOT, reasonId, 'rounds', '1.json'), 'utf8'))
const reasonMsg = reasonRound.messages[0]
assert.equal(reasonMsg.text, '最终回答', 'stream-json result becomes the answer')
assert.equal(reasonMsg.reasoning, '先检查前提', 'thinking block captured as reasoning')
console.log('reasoning capture OK')

// --- stream-json behind a wrapper script (flags hidden in the script) -------
const wrapOpen = await tool.execute(
  {
    action: 'open',
    topic: '包装脚本思考流测试',
    roster: [
      { name: 'wrapped', role: '包装脚本', command: 'bash', args: ['-c', `cat ${streamFixture}`], timeoutSeconds: 5 },
    ],
  },
  exec,
)
const wrapId = /会诊 (\S+) · open/.exec(wrapOpen.text)?.[1]
const wrapRound = JSON.parse(readFileSync(join(ROOT, wrapId, 'rounds', '1.json'), 'utf8'))
const wrapMsg = wrapRound.messages[0]
assert.equal(wrapMsg.text, '最终回答', 'stream-json auto-detected without declared flags')
assert.equal(wrapMsg.reasoning, '先检查前提', 'thinking still captured through a wrapper')
console.log('wrapper stream-json autodetect OK')

// --- inlineFiles: doctors without file tools get attachment contents in the prompt
const attachFixture = '/tmp/council-attach-fixture.md'
writeFileSync(attachFixture, 'ATTACHMENT-BODY-12345\n')
const inlineOpen = await tool.execute(
  {
    action: 'open',
    topic: '内联附件测试',
    files: [attachFixture],
    roster: [
      { name: 'inliner', role: '无工具医生', command: 'bash', args: ['-c', 'cat'], timeoutSeconds: 5, inlineFiles: true },
    ],
  },
  exec,
)
const inlineId = /会诊 (\S+) · open/.exec(inlineOpen.text)?.[1]
const inlineRound = JSON.parse(readFileSync(join(ROOT, inlineId, 'rounds', '1.json'), 'utf8'))
const inlineMsg = inlineRound.messages[0]
assert.ok(inlineMsg.text.includes('ATTACHMENT-BODY-12345'), 'inlineFiles doctor receives attachment contents in the prompt')
console.log('inlineFiles OK')

// --- registry default doctors ----------------------------------------------
writeFileSync(
  join(ROOT, 'doctors.json'),
  JSON.stringify({
    doctors: [
      { name: 'default-doc', role: '默认专家', command: 'bash', args: ['-c', 'printf "默认专家回答\\n"'], timeoutSeconds: 5, default: true },
      { name: 'extra-doc', role: '候选专家', command: 'bash', args: ['-c', 'printf "候选专家回答\\n"'], timeoutSeconds: 5 },
    ],
  }),
)
const defOpen = await tool.execute({ action: 'open', topic: '默认专家测试' }, exec)
const defId = /会诊 (\S+) · open/.exec(defOpen.text)?.[1]
const defMeta = JSON.parse(readFileSync(join(ROOT, defId, 'meta.json'), 'utf8'))
assert.deepEqual(defMeta.doctors.map((d) => d.name), ['default-doc'], 'default invites only flagged registry doctors')
const ropOpen = await tool.execute({ action: 'open', topic: '点名专家测试', roster: [{ name: 'extra-doc' }] }, exec)
const ropId = /会诊 (\S+) · open/.exec(ropOpen.text)?.[1]
const ropMeta = JSON.parse(readFileSync(join(ROOT, ropId, 'meta.json'), 'utf8'))
assert.deepEqual(ropMeta.doctors.map((d) => d.name), ['extra-doc'], 'roster by name resolves a registry doctor')
rmSync(join(ROOT, 'doctors.json'), { force: true })
console.log('registry default OK')

// --- config route + unlimited rounds ---------------------------------------
const configRoute = routes.find((r) => r.path === '/dsh-council/config')
const cfgGet = makeRes()
await configRoute.handler({ method: 'GET', url: '/dsh-council/config' }, cfgGet)
const cfgDefaults = JSON.parse(cfgGet.body)
assert.equal(cfgDefaults.maxRounds, 3, 'config GET returns patch maxRounds')
assert.equal(cfgDefaults.maxStatementChars, 8000, 'config GET returns default statement cap')
assert.equal(cfgDefaults.historyBudget, 60000, 'config GET returns default history budget')
assert.equal(cfgDefaults.councilDir, ROOT, 'config GET returns councilDir')
assert.equal(cfgDefaults.injectUtterances, false, 'config GET returns injectUtterances default')

const postBody = (payload) => ({
  method: 'POST',
  url: '/dsh-council/config',
  async *[Symbol.asyncIterator]() {
    yield Buffer.from(JSON.stringify(payload))
  },
})
const cfgPost = makeRes()
await configRoute.handler(postBody({ maxRounds: -1, maxStatementChars: 2000, historyBudget: 12000, councilDir: join(ROOT, 'alt'), injectUtterances: true }), cfgPost)
assert.equal(JSON.parse(cfgPost.body).ok, true, 'config POST accepts -1')
const cfgGet2 = makeRes()
await configRoute.handler({ method: 'GET', url: '/dsh-council/config' }, cfgGet2)
assert.equal(JSON.parse(cfgGet2.body).maxRounds, -1, 'runtime config overrides patch value')
assert.equal(JSON.parse(cfgGet2.body).maxStatementChars, 2000, 'runtime statement cap applied')
assert.equal(JSON.parse(cfgGet2.body).historyBudget, 12000, 'runtime history budget applied')
assert.equal(JSON.parse(cfgGet2.body).councilDir, join(ROOT, 'alt'), 'runtime councilDir applied')
assert.equal(JSON.parse(cfgGet2.body).injectUtterances, true, 'runtime injectUtterances applied')

const cfgBad = makeRes()
await configRoute.handler(postBody({ maxRounds: 0 }), cfgBad)
assert.equal(cfgBad.code, 400, 'zero maxRounds rejected')
const cfgBad2 = makeRes()
await configRoute.handler(postBody({ maxStatementChars: 10 }), cfgBad2)
assert.equal(cfgBad2.code, 400, 'too-small statement cap rejected')

const unlimitedOpen = await tool.execute({ action: 'open', topic: '无限轮测试' }, exec)
const unlimitedId = /会诊 (\S+) · open/.exec(unlimitedOpen.text)?.[1]
for (let round = 2; round <= 5; round += 1) {
  const next = await tool.execute({ action: 'round', id: unlimitedId }, exec)
  assert.ok(next.text.includes(`第 ${round} 轮`), `unlimited round ${round} allowed`)
}
await tool.execute({ action: 'close', id: unlimitedId }, exec)
rmSync(join(ROOT, 'config.json'), { force: true })
console.log('config + unlimited rounds OK')

// --- doctor env + history truncation ---------------------------------------
const envOpen = await tool.execute(
  {
    action: 'open',
    topic: 'env 注入测试',
    roster: [
      { name: 'envdoc', role: '环境', command: 'bash', args: ['-c', 'printf "council=%s\\n" "$COUNCIL_ID"'], timeoutSeconds: 5 },
    ],
  },
  exec,
)
const envId = /会诊 (\S+) · open/.exec(envOpen.text)?.[1]
assert.ok(envOpen.text.includes(`council=${envId}`), 'COUNCIL_ID injected into doctor env')

const longOpen = await tool.execute(
  {
    action: 'open',
    topic: '历史截断测试',
    roster: [
      { name: 'longdoc', role: '长文', command: 'bash', args: ['-c', 'head -c 9000 /dev/zero | tr "\\0" "x"'], timeoutSeconds: 5 },
      { name: 'echo-doc', role: '回声', command: 'bash', args: ['-c', 'cat'], timeoutSeconds: 5 },
    ],
  },
  exec,
)
const longId = /会诊 (\S+) · open/.exec(longOpen.text)?.[1]
const longRound2 = await tool.execute({ action: 'round', id: longId }, exec)
const longRoundFile = JSON.parse(readFileSync(join(ROOT, longId, 'rounds', '2.json'), 'utf8'))
const echoDoc = longRoundFile.messages.find((m) => m.name === 'echo-doc')
assert.ok(echoDoc.text.includes('…（截断：原文 9000 字）'), 'long statement truncated in history package')
assert.ok(echoDoc.text.length < 20000, 'history package stays bounded')
console.log('env + history budget OK')

// --- async open/round ------------------------------------------------------
const asyncOpen = await tool.execute(
  {
    action: 'open',
    topic: '异步测试',
    async: true,
    roster: [
      { name: 'asyncdoc', role: '异步', command: 'bash', args: ['-c', 'sleep 0.4; printf "异步回答\\n"'], timeoutSeconds: 5 },
    ],
  },
  exec,
)
assert.ok(asyncOpen.text.includes('已在后台开始'), 'async open returns immediately')
const asyncId = /会诊 (\S+) · open/.exec(asyncOpen.text)?.[1]
const asyncShow1 = await tool.execute({ action: 'show', id: asyncId }, exec)
assert.ok(asyncShow1.text.includes('后台正在跑'), 'show reports the background round')
await new Promise((resolve) => setTimeout(resolve, 1500))
const asyncShow2 = await tool.execute({ action: 'show', id: asyncId }, exec)
assert.ok(asyncShow2.text.includes('异步回答'), 'async round result lands in rounds/')
const asyncRound = await tool.execute({ action: 'round', id: asyncId, async: true }, exec)
assert.ok(asyncRound.text.includes('已在后台开始'), 'async round returns immediately')
await new Promise((resolve) => setTimeout(resolve, 1500))
const asyncShow3 = await tool.execute({ action: 'show', id: asyncId }, exec)
assert.ok(asyncShow3.text.includes('第 2 轮'), 'async round 2 recorded')
console.log('async OK')

// --- external chair: close asks the configured doctor for a synthesis -------
writeFileSync(join(ROOT, 'config.json'), JSON.stringify({ chair: 'echo-a' }))
const chairOpen = await tool.execute(
  { action: 'open', topic: '主持人测试', doctors: ['echo-a', 'echo-b'] },
  exec,
)
const chairId = /会诊 (\S+) · open/.exec(chairOpen.text)?.[1]
const chairClosed = await tool.execute({ action: 'close', id: chairId }, exec)
assert.ok(chairClosed.text.includes('【主持人综合（echo-a）】'), 'close calls the external chair')
rmSync(join(ROOT, 'config.json'), { force: true })
console.log('external chair OK')

// --- no-chair mode: experts carry convergence signals ----------------------
writeFileSync(join(ROOT, 'config.json'), JSON.stringify({ chair: 'none' }))
const noChairOpen = await tool.execute(
  {
    action: 'open',
    topic: '无主持人测试',
    roster: [
      { name: 'resolver', role: '专家A', command: 'bash', args: ['-c', 'printf "我认为已解决。\\n[状态] 已解决\\n[下一轮焦点] 无\\n"'], timeoutSeconds: 5 },
      { name: 'asker', role: '专家B', command: 'bash', args: ['-c', 'printf "还需确认。\\n[状态] 需继续\\n[下一轮焦点] 请给出反例\\n"'], timeoutSeconds: 5 },
    ],
  },
  exec,
)
const noChairId = /会诊 (\S+) · open/.exec(noChairOpen.text)?.[1]
const noChairRound = await tool.execute({ action: 'round', id: noChairId }, exec)
assert.ok(noChairRound.text.includes('专家收敛信号'), 'no-chair round reports convergence signals')
assert.ok(noChairRound.text.includes('已解决：resolver'), 'resolved expert listed')
assert.ok(noChairRound.text.includes('下一轮焦点建议：请给出反例'), 'pending focus suggestion surfaced')
assert.ok(noChairRound.text.includes('继续 action:"round"'), 'not converged suggests another round')
await tool.execute({ action: 'close', id: noChairId }, exec)

const allResolvedOpen = await tool.execute(
  {
    action: 'open',
    topic: '全部已解决测试',
    roster: [
      { name: 'r1', role: '专家A', command: 'bash', args: ['-c', 'printf "[状态] 已解决\\n[下一轮焦点] 无\\n"'], timeoutSeconds: 5 },
      { name: 'r2', role: '专家B', command: 'bash', args: ['-c', 'printf "[状态] 已解决\\n[下一轮焦点] 无\\n"'], timeoutSeconds: 5 },
    ],
  },
  exec,
)
const allId = /会诊 (\S+) · open/.exec(allResolvedOpen.text)?.[1]
const allRound = await tool.execute({ action: 'round', id: allId }, exec)
assert.ok(allRound.text.includes('多数专家认为已解决，可以 action:"close"'), 'unanimous resolved suggests close')
await tool.execute({ action: 'close', id: allId }, exec)
rmSync(join(ROOT, 'config.json'), { force: true })
console.log('no-chair mode OK')

console.log('\nALL TESTS PASSED')
