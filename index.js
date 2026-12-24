// dsh-council — 多方会诊（Multi-party council）for DeepSeek Harness.
//
// 把若干「外部评审机制」（codex exec / claude -p 之类的无头 CLI）召集到一个
// 会诊庭里：首轮各医生独立发言（互不可见，防锚定），后续轮把全部历史喂给
// 每个医生，要求点名回应/反驳/修正；主持人（宿主 agent）根据分歧决定跑几轮
// 并写最终综合判断。
//
// 设计要点：
// - 零第三方依赖（只用 node: 内置模块），本地安装不会因 DSH 全局路径变化而失效。
// - 医生是可配置注册表（config.doctors）：加一个新机制 = 加一条配置，不写代码。
// - 每轮一个独立工具调用：主持人可以在轮与轮之间读发言、决定收敛或换焦点。
// - 所有发言落盘（rounds/N.json + transcript.md），可追溯、可重放、可归档。
// - 并发调用所有医生，单个医生失败只记录错误，不拖垮整轮。
//
// 工具：council(action: open | round | close | show)

import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** Cordis plugin name. */
export const name = 'dsh-council'

/** Services used by the council tool. */
export const inject = ['tools', 'workingDirectory']

/** 默认参与者：与 ~/dsh/ask-sol.sh / ask-astra.sh / ask-fable.sh 同源，但走裸 CLI，
 *  避免把各脚本里写死的项目 HEAD（Mind 背景）带进任意议题。 */
const DEFAULT_DOCTORS = [
  {
    name: 'sol',
    role: '外部评审 A · GPT-6.2-Sol（要结论、要执行细节）',
    command: 'codex',
    args: [
      'exec',
      '--skip-git-repo-check',
      '-c',
      'model="gpt-6.2-sol"',
      '-c',
      'model_reasoning_effort="xhigh"',
      '-o',
      '{lastMessage}',
      '{prompt}',
    ],
    timeoutSeconds: 900,
  },
  {
    name: 'astra',
    role: '外部评审 B · GPT-6.3-Astra（抓机理、找反例）',
    command: 'codex',
    args: [
      'exec',
      '--skip-git-repo-check',
      '-c',
      'model="gpt-6.3-astra"',
      '-c',
      'model_reasoning_effort="xhigh"',
      '-o',
      '{lastMessage}',
      '{prompt}',
    ],
    timeoutSeconds: 900,
  },
  {
    name: 'fable',
    role: '外部评审 C · Claude Fable 5.2（质疑根本设计）',
    command: 'claude',
    args: ['-p', '--model', 'claude-fable-5-2', '--effort', 'xhigh', '--thinking-display', 'summarized', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', '{prompt}'],
    timeoutSeconds: 1800,
  },
]

/** 会议目录默认放在 ~/.dsh/council，避免污染项目工作区。 */
const DEFAULT_COUNCIL_DIR = join(homedir(), '.dsh', 'council')

const MAX_PROMPT_ARGV = 100_000

// ---------------------------------------------------------------------------
// 配置归一化
// ---------------------------------------------------------------------------

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function normalizeDoctor(raw, index) {
  if (raw === null || typeof raw !== 'object') throw new Error(`council: doctors[${index}] must be an object`)
  const name = isNonEmptyString(raw.name) ? raw.name.trim() : ''
  const command = isNonEmptyString(raw.command) ? raw.command.trim() : ''
  if (!name) throw new Error(`council: doctors[${index}].name is required`)
  if (!command) throw new Error(`council: doctors[${index}].command is required`)
  const args = Array.isArray(raw.args) ? raw.args.filter((a) => typeof a === 'string') : ['{prompt}']
  const timeoutSeconds = Number.isFinite(raw.timeoutSeconds) && raw.timeoutSeconds > 0 ? raw.timeoutSeconds : 900
  return {
    name,
    role: isNonEmptyString(raw.role) ? raw.role.trim() : '外部评审',
    command,
    args: args.length > 0 ? args : ['{prompt}'],
    timeoutSeconds,
    ...(raw.streamJson === true ? { streamJson: true } : {}),
    ...(raw.inlineFiles === true ? { inlineFiles: true } : {}),
    ...(raw.default === true ? { default: true } : {}),
    ...(raw.env && typeof raw.env === 'object'
      ? {
          env: Object.fromEntries(
            Object.entries(raw.env).filter(([, value]) => typeof value === 'string'),
          ),
        }
      : {}),
  }
}

function normalizeConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const doctorsRaw = Array.isArray(raw.doctors) && raw.doctors.length > 0 ? raw.doctors : DEFAULT_DOCTORS
  const doctors = doctorsRaw.map(normalizeDoctor)
  const seen = new Set()
  for (const doctor of doctors) {
    if (seen.has(doctor.name)) throw new Error(`council: duplicate doctor name "${doctor.name}"`)
    seen.add(doctor.name)
  }
  const dirRaw = isNonEmptyString(raw.councilDir) ? raw.councilDir.trim() : ''
  const councilDir = dirRaw
    ? resolve(dirRaw.startsWith('~') ? join(homedir(), dirRaw.slice(1)) : dirRaw)
    : DEFAULT_COUNCIL_DIR
  const maxRounds = Number.isInteger(raw.maxRounds) && raw.maxRounds >= 1 ? raw.maxRounds : 6
  // 发言默认不再注入会话上下文（保持会诊上下文纯净）；需要时显式打开。
  const injectUtterances = raw.injectUtterances === true
  // 发言包预算：单条发言上限 / 历史总预算（字符）。防止长发言撑爆 prompt。
  const maxStatementChars =
    Number.isInteger(raw.maxStatementChars) && raw.maxStatementChars >= 100 ? raw.maxStatementChars : 8000
  const historyBudget =
    Number.isInteger(raw.historyBudget) && raw.historyBudget >= 1000 ? raw.historyBudget : 60000
  // 主持人：默认 'main'（主对话模型）；也可指定某位医生名，闭会时由它写综合。
  const chair = isNonEmptyString(raw.chair) ? raw.chair.trim() : 'main'
  return { councilDir, doctors, maxRounds, injectUtterances, maxStatementChars, historyBudget, chair }
}

/**
 * 按会诊临时组阁：roster 里的医生覆盖同名配置项，未配置过的则完整定义。
 * 只覆盖 roster 明确给出的字段，避免丢默认超时/角色。
 */
function resolveRoster(rawList, configDoctors) {
  const resolved = rawList.map((raw, index) => {
    if (raw === null || typeof raw !== 'object') throw new Error(`council: roster[${index}] must be an object`)
    const base = configDoctors.find((doctor) => doctor.name === raw.name)
    const merged = base ? { ...base } : {}
    for (const key of ['role', 'command', 'args', 'timeoutSeconds']) {
      if (raw[key] !== undefined) merged[key] = raw[key]
    }
    // Flags that change how the doctor is invoked must survive an ad-hoc roster
    // override too, otherwise a roster entry silently loses them.
    if (raw.streamJson !== undefined) merged.streamJson = raw.streamJson === true
    if (raw.inlineFiles !== undefined) merged.inlineFiles = raw.inlineFiles === true
    if (raw.env !== undefined && raw.env !== null && typeof raw.env === 'object') merged.env = raw.env
    merged.name = raw.name
    return normalizeDoctor(merged, index)
  })
  const seen = new Set()
  for (const doctor of resolved) {
    if (seen.has(doctor.name)) throw new Error(`council: duplicate doctor name "${doctor.name}" in roster`)
    seen.add(doctor.name)
  }
  return resolved
}

/** 校验并合并一份配置补丁；返回 { ok, error } 或 { ok: true }。 */
function applyConfigPatch(config, body) {
  const next = {}
  if (body?.maxRounds !== undefined) {
    const value = Number(body.maxRounds)
    if (!isValidMaxRounds(value)) return { ok: false, error: 'maxRounds must be -1 (unlimited) or an integer >= 1' }
    next.maxRounds = value
  }
  if (body?.maxStatementChars !== undefined) {
    const value = Number(body.maxStatementChars)
    if (!Number.isInteger(value) || value < 100) return { ok: false, error: 'maxStatementChars must be an integer >= 100' }
    next.maxStatementChars = value
  }
  if (body?.historyBudget !== undefined) {
    const value = Number(body.historyBudget)
    if (!Number.isInteger(value) || value < 1000) return { ok: false, error: 'historyBudget must be an integer >= 1000' }
    next.historyBudget = value
  }
  if (body?.injectUtterances !== undefined) {
    if (typeof body.injectUtterances !== 'boolean') return { ok: false, error: 'injectUtterances must be a boolean' }
    next.injectUtterances = body.injectUtterances
  }
  if (body?.chair !== undefined) {
    const value = typeof body.chair === 'string' ? body.chair.trim() : ''
    if (value.length === 0) return { ok: false, error: 'chair must be "main" or a doctor name' }
    next.chair = value
  }
  if (body?.councilDir !== undefined) {
    if (typeof body.councilDir !== 'string' || body.councilDir.trim().length === 0) {
      return { ok: false, error: 'councilDir must be a non-empty string' }
    }
    const expanded = body.councilDir.trim().startsWith('~')
      ? join(homedir(), body.councilDir.trim().slice(1))
      : body.councilDir.trim()
    next.councilDir = resolve(expanded)
    try {
      mkdirSync(next.councilDir, { recursive: true })
    } catch {
      return { ok: false, error: 'councilDir is not creatable' }
    }
  }
  if (Object.keys(next).length === 0) return { ok: false, error: 'no known fields in body' }
  const current = readRuntimeConfig()
  mkdirSync(config.councilDir, { recursive: true })
  writeFileSync(runtimeConfigPath(), `${JSON.stringify({ ...current, ...next }, null, 2)}\n`)
  return { ok: true }
}

function configSnapshot(config) {
  const effective = effectiveConfig(config)
  return {
    maxRounds: effective.maxRounds,
    maxStatementChars: effective.maxStatementChars,
    historyBudget: effective.historyBudget,
    councilDir: effective.councilDir,
    injectUtterances: effective.injectUtterances,
    chair: effective.chair,
  }
}

/** 运行时配置文件固定在 ~/.dsh/council/config.json（不随 councilDir 切换而搬家）。 */
function runtimeConfigPath() {
  return process.env.DSH_COUNCIL_CONFIG || join(homedir(), '.dsh', 'council', 'config.json')
}

function readRuntimeConfig() {
  try {
    const parsed = JSON.parse(readFileSync(runtimeConfigPath(), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function isValidMaxRounds(value) {
  return Number.isInteger(value) && (value === -1 || value >= 1)
}

/** 合并运行时配置（目前只有 maxRounds：-1 = 无限轮）。 */
function effectiveConfig(config) {
  const runtime = readRuntimeConfig()
  const maxRounds = isValidMaxRounds(runtime.maxRounds) ? runtime.maxRounds : config.maxRounds
  const maxStatementChars =
    Number.isInteger(runtime.maxStatementChars) && runtime.maxStatementChars >= 100
      ? runtime.maxStatementChars
      : config.maxStatementChars
  const historyBudget =
    Number.isInteger(runtime.historyBudget) && runtime.historyBudget >= 1000
      ? runtime.historyBudget
      : config.historyBudget
  const injectUtterances =
    typeof runtime.injectUtterances === 'boolean' ? runtime.injectUtterances : config.injectUtterances
  const chair = isNonEmptyString(runtime.chair) ? runtime.chair.trim() : config.chair
  const councilDir =
    typeof runtime.councilDir === 'string' && runtime.councilDir.trim()
      ? resolve(
          runtime.councilDir.trim().startsWith('~')
            ? join(homedir(), runtime.councilDir.trim().slice(1))
            : runtime.councilDir.trim(),
        )
      : config.councilDir
  return { ...config, councilDir, maxRounds, maxStatementChars, historyBudget, injectUtterances, chair }
}

/** 专家注册表：<councilDir>/doctors.json，插件侧可列/删，添加走 add-expert skill。 */
function registryPath(config) {
  return join(config.councilDir, 'doctors.json')
}

function readRegistry(config) {
  const file = registryPath(config)
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.doctors) ? parsed.doctors : []
    const doctors = []
    for (const raw of list) {
      try {
        doctors.push(normalizeDoctor(raw, doctors.length))
      } catch {
        /* skip broken entries */
      }
    }
    return doctors
  } catch {
    return []
  }
}

/** 会诊默认邀请：注册表里标了 default 的专家；没有则用内置配置。 */
function defaultDoctors(config) {
  const flagged = readRegistry(config).filter((doctor) => doctor.default === true)
  return flagged.length > 0 ? flagged : config.doctors
}

/** 内置默认医生 + 注册表（同名覆盖）。 */
function doctorsWithRegistry(config) {
  const registry = readRegistry(config)
  if (registry.length === 0) return config.doctors
  const byName = new Map(config.doctors.map((doctor) => [doctor.name, doctor]))
  for (const doctor of registry) byName.set(doctor.name, doctor)
  return [...byName.values()]
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function nowIso() {
  return new Date().toISOString()
}

function localStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function makeId(topic) {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const slug = [...topic]
    .map((ch) => (/[\p{L}\p{N}._-]/u.test(ch) ? ch : '-'))
    .join('')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24)
  return `${stamp}-${slug || 'council'}`
}

function isSafeId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 160 && /^[\p{L}\p{N}._-]+$/u.test(id)
}

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
}

/** 清掉 codex exec 常见噪声行（banner、tokens used 统计）。 */
function cleanOutput(raw) {
  const lines = stripAnsi(String(raw ?? '')).split('\n')
  const kept = []
  let skipNumber = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^tokens used$/i.test(trimmed)) {
      skipNumber = true
      continue
    }
    if (skipNumber) {
      if (/^[\d,]+$/.test(trimmed)) {
        skipNumber = false
        continue
      }
      skipNumber = false
    }
    if (trimmed === 'codex') continue
    kept.push(line)
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

function countChars(text) {
  return [...String(text ?? '')].length
}

// ---------------------------------------------------------------------------
// 外部医生调用
// ---------------------------------------------------------------------------

/**
 * 跑一个医生的一次发言。
 * @returns {Promise<{ text: string, error?: string, durationMs: number }>}
 */
function runDoctor(doctor, prompt, options) {
  const { cwd, signal, lastMessagePath } = options
  const timeoutMs = doctor.timeoutSeconds * 1000
  const startedAt = Date.now()
  // claude -p --output-format stream-json --verbose emits JSONL events; parse
  // thinking blocks so the council can show the doctor's reasoning live.
  const declaredStreamJson =
    doctor.streamJson === true ||
    doctor.args.some((arg, index, all) => arg === '--output-format' && all[index + 1] === 'stream-json')
  // Wrapper scripts (e.g. ask-fable-council.sh) hide `--output-format
  // stream-json` inside their own args, so also detect the JSONL stream from
  // the output itself: claude's stream-json lines all start with {"type":...
  let streamJson = declaredStreamJson
  const looksLikeStreamJson = (value) => /^\s*\{\s*"type"\s*:/.test(value)
  const streamState = { text: '', reasoning: '', result: '' }
  let lineBuf = ''
  const onStreamLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    try {
      const event = JSON.parse(trimmed)
      if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
        for (const block of event.message.content) {
          if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
            streamState.reasoning += block.thinking
            options.onReasoning?.(streamState.reasoning)
          } else if (block?.type === 'text' && typeof block.text === 'string') {
            streamState.text += block.text
          }
        }
      } else if (event.type === 'result' && typeof event.result === 'string') {
        streamState.result = event.result
      }
    } catch {
      /* ignore malformed lines */
    }
  }

  return new Promise((finish) => {
    const useStdin = !doctor.args.includes('{prompt}') || prompt.length > MAX_PROMPT_ARGV
    const args = doctor.args
      .map((arg) => {
        if (arg === '{prompt}') return useStdin ? null : prompt
        if (arg === '{lastMessage}') return lastMessagePath ?? ''
        if (arg === '{cwd}') return cwd
        return arg
      })
      .filter((arg) => arg !== null)

    let child
    try {
      child = spawn(doctor.command, args, {
        cwd,
        env: {
          ...process.env,
          ...(doctor.env ?? {}),
          ...(options.councilId ? { COUNCIL_ID: options.councilId } : {}),
        },
        stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        detached: true,
      })
    } catch (error) {
      finish({ text: '', error: `${doctor.command}: ${error?.message ?? error}`, durationMs: Date.now() - startedAt })
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    let killed = ''

    const killGroup = () => {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      }
    }

    const cleanup = () => {
      clearTimeout(timer)
      try {
        signal?.removeEventListener('abort', onAbort)
      } catch {
        /* ignore */
      }
    }

    const settle = (value) => {
      if (settled) return
      settled = true
      cleanup()
      finish(value)
    }

    const timer = setTimeout(() => {
      killed = 'timeout'
      killGroup()
    }, timeoutMs)

    const onAbort = () => {
      killed = 'aborted'
      killGroup()
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (chunk) => {
      const text = String(chunk)
      stdout += text
      if (!streamJson) {
        if (!looksLikeStreamJson(stdout)) return
        streamJson = true
        lineBuf = stdout
      } else {
        lineBuf += text
      }
      let index
      while ((index = lineBuf.indexOf('\n')) >= 0) {
        onStreamLine(lineBuf.slice(0, index))
        lineBuf = lineBuf.slice(index + 1)
      }
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (error) => {
      settle({ text: '', error: `${doctor.command}: ${error?.message ?? error}`, durationMs: Date.now() - startedAt })
    })

    if (child.stdin) {
      // A doctor that never reads stdin (or exits early) can make this write fail
      // with EPIPE; the answer is still in stdout, so swallow the pipe error.
      child.stdin.on('error', () => {})
      child.stdin.end(useStdin ? prompt : '')
    }

    child.on('close', (code) => {
      if (!streamJson && looksLikeStreamJson(stdout)) {
        streamJson = true
        lineBuf = stdout
      }
      if (streamJson && lineBuf.trim().length > 0) onStreamLine(lineBuf)
      let text = ''
      if (streamJson) {
        text = (streamState.result || streamState.text).trim()
      } else {
        try {
          if (lastMessagePath && existsSync(lastMessagePath)) text = readFileSync(lastMessagePath, 'utf8').trim()
        } catch {
          /* ignore */
        }
      }
      if (!text) text = cleanOutput(stdout)
      const reasoning = streamState.reasoning.trim()
      const durationMs = Date.now() - startedAt
      if (killed === 'aborted') {
        settle({ text: '', reasoning, error: '已取消', durationMs })
        return
      }
      if (killed === 'timeout') {
        settle({ text: '', reasoning, error: `超时（${doctor.timeoutSeconds}s）`, durationMs })
        return
      }
      if (code !== 0 && !text) {
        const tail = cleanOutput(stderr).split('\n').slice(-4).join(' ').slice(0, 400)
        settle({ text: '', reasoning, error: `exit ${code}${tail ? `：${tail}` : ''}`, durationMs })
        return
      }
      if (!text) {
        const tail = cleanOutput(stderr).split('\n').slice(-4).join(' ').slice(0, 400)
        settle({ text: '', reasoning, error: `空输出${code !== 0 ? `（exit ${code}）` : ''}${tail ? `：${tail}` : ''}`, durationMs })
        return
      }
      settle({ text, reasoning, durationMs })
    })
  })
}

// ---------------------------------------------------------------------------
// 发言记录
// ---------------------------------------------------------------------------

function councilDirOf(config, id) {
  const dir = resolve(config.councilDir, id)
  const root = `${config.councilDir}/`
  if (!dir.startsWith(root)) throw new Error(`council: invalid id "${id}"`)
  return dir
}

function loadMeta(dir) {
  const file = join(dir, 'meta.json')
  if (!existsSync(file)) throw new Error(`council: no such council at ${dir}（先用 action:"open" 开会）`)
  return JSON.parse(readFileSync(file, 'utf8'))
}

function saveMeta(dir, meta) {
  meta.updatedAt = nowIso()
  writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`)
}

function loadRounds(dir) {
  const roundsDir = join(dir, 'rounds')
  if (!existsSync(roundsDir)) return []
  return readdirSync(roundsDir)
    .filter((file) => /^\d+\.json$/.test(file))
    .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
    .map((file) => JSON.parse(readFileSync(join(roundsDir, file), 'utf8')))
}

function saveRound(dir, record) {
  const roundsDir = join(dir, 'rounds')
  if (!existsSync(roundsDir)) mkdirSync(roundsDir, { recursive: true })
  writeFileSync(join(roundsDir, `${record.round}.json`), `${JSON.stringify(record, null, 2)}\n`)
}

function appendTranscript(dir, roundNo, messages, headerNote = '') {
  const lines = [`## 第 ${roundNo} 轮${headerNote ? ` · ${headerNote}` : ''} · ${localStamp()}`, '']
  for (const message of messages) {
    lines.push(`### ${message.name}${message.role ? `（${message.role}）` : ''}${message.skipped ? ' · 弃权' : ''}`, '')
    if (message.error) lines.push(`> 失败：${message.error}`)
    else lines.push(message.text)
    lines.push('')
  }
  lines.push('---', '')
  appendFileSync(join(dir, 'transcript.md'), lines.join('\n'))
}

function writeTranscriptHeader(dir, meta) {
  const lines = [
    `# 多方会诊 · ${meta.topic}`,
    '',
    `- id：${meta.id}`,
    `- 创建：${meta.createdAt}`,
    `- 参与者：${meta.doctors.map((d) => `${d.name}（${d.role}）`).join('、')}`,
    '',
    meta.context?.trim() ? `## 背景材料\n\n${meta.context.trim()}\n` : '',
    `## 会诊规则（全程生效）\n\n${COUNCIL_RULES}\n`,
    meta.files?.length ? `## 附件\n\n${meta.files.map((f) => `- ${f}`).join('\n')}\n` : '',
    '---',
    '',
  ]
  writeFileSync(join(dir, 'transcript.md'), lines.filter(Boolean).join('\n'))
}

/**
 * 把一条专家发言变成会话里可见的上下文消息（deferContext 注入）。
 * 未知 source kind 在客户端会用 bare kind 作为行标签，因此用 council-speaker。
 */
function speakerContextMessage(meta, roundNo, doctor, text) {
  return Object.freeze({
    role: 'user',
    id: randomUUID(),
    content: Object.freeze([
      Object.freeze({
        type: 'text',
        text: `【会诊发言 · 第 ${roundNo} 轮 · ${doctor.name}】\n${text}`,
      }),
    ]),
    source: Object.freeze({
      kind: 'council-speaker',
      form: 'notice',
      summary: `${doctor.name} · 第 ${roundNo} 轮发言`,
    }),
  })
}

/** 医生按规则主动弃权时的标记；不算失败，也不强制每轮说话。 */
function isSkipReply(text) {
  const head = String(text ?? '').trim().slice(0, 48)
  return /^[（(【\[]?\s*(本轮)?(不回应|无需回应|不需要回应|无需补充|跳过|skip)/iu.test(head)
}

/** 默认值；实际值来自插件配置（maxStatementChars / historyBudget）。 */
const DEFAULT_MAX_STATEMENT_CHARS = 8000
const DEFAULT_HISTORY_BUDGET = 60000

function truncateForHistory(text, maxChars) {
  const value = String(text ?? '')
  const limit = Number.isInteger(maxChars) ? maxChars : DEFAULT_MAX_STATEMENT_CHARS
  if (limit <= 0) return value
  return value.length <= limit ? value : `${value.slice(0, limit)}\n…（截断：原文 ${value.length} 字）`
}

/** 把一轮里所有专家的发言整理成一个「发言包」，整包分发给所有人。 */
function roundPackage(round, config) {
  const header = `【第 ${round.round} 轮发言包】${round.relayedFrom ? `（转发自 ${round.relayedFrom}）` : ''}`
  const body = round.messages
    .map((message) => {
      const label = `◆ ${message.name}${message.role ? `（${message.role}）` : ''}${message.skipped ? ' · 弃权' : ''}`
      const text = message.error ? `（发言失败：${message.error}）` : truncateForHistory(message.text, config?.maxStatementChars)
      return `${label}\n${text}`
    })
    .join('\n\n')
  return `${header}\n${body}`
}

function historyText(rounds, config) {
  const budget =
    Number.isInteger(config?.historyBudget) && config.historyBudget >= 1000
      ? config.historyBudget
      : DEFAULT_HISTORY_BUDGET
  const kept = []
  let used = 0
  for (let index = rounds.length - 1; index >= 0; index -= 1) {
    const pkg = roundPackage(rounds[index], config)
    if (used + pkg.length > budget && kept.length > 0) {
      kept.unshift(`（更早的 ${index + 1} 轮因超预算省略）`)
      break
    }
    const slice = pkg.length > budget ? pkg.slice(-budget) : pkg
    kept.unshift(slice)
    used += slice.length
  }
  return kept.join('\n\n')
}

/** 无主持人模式：解析每位专家发言末尾的收敛信号。 */
function parseSignals(text) {
  const value = String(text ?? '')
  const statusMatch = /\[状态\]\s*(已解决|需继续|需证据)/.exec(value)
  const focusMatch = /\[下一轮焦点\]\s*(.+)/.exec(value)
  return {
    status: statusMatch?.[1] ?? '',
    focus: (focusMatch?.[1] ?? '').trim().slice(0, 200),
  }
}

/** 汇总本轮的专家收敛信号，供无主持人模式推进/结束。 */
function summarizeSignals(messages) {
  const rows = messages
    .filter((message) => message.text && !message.error)
    .map((message) => ({ name: message.name, role: message.role, ...parseSignals(message.text) }))
  if (rows.length === 0) return ''
  const resolved = rows.filter((row) => row.status === '已解决').map((row) => row.name)
  const pending = rows.filter((row) => row.status !== '已解决')
  const lines = ['【专家收敛信号】（无主持人模式）']
  if (resolved.length > 0) lines.push(`- 已解决：${resolved.join('、')}`)
  if (pending.length > 0) {
    lines.push(`- 未解决：${pending.map((row) => `${row.name}${row.status ? `（${row.status}）` : ''}`).join('、')}`)
    const focuses = pending.map((row) => row.focus).filter(Boolean)
    if (focuses.length > 0) lines.push(`- 下一轮焦点建议：${focuses.join('；')}`)
  }
  const majority = resolved.length * 2 > rows.length
  lines.push(`- 建议：${majority ? '多数专家认为已解决，可以 action:"close" 闭会' : '继续 action:"round"（可用上面的焦点建议作为 focus）'}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Prompt 模板
// ---------------------------------------------------------------------------

/** 贯穿全程的会诊规则：每一轮 prompt 都原样带上，不是一次性说明。 */
const COUNCIL_RULES = [
  '【会诊规则】（贯穿全程，每一轮都适用）',
  '1. 你只代表你自己发言。针对其他专家的回复，只发表你自己的意见、看法和分析结果；',
  '2. 不替别人总结、转述或复述观点，不假装代表其他专家，也不改写他们的结论；',
  '3. 需要引用别人时，只引用到能说明你同意或反对哪一点为止，引用后立刻给出你自己的判断；',
  '4. 不要修改会诊材料或任何文件；没有依据的地方明确说「这需要验证」，不要编造数字或引文；',
  '5. 不必每轮都回应。只在你认为有新的判断、不同意见或值得补充的分析时才发言；若这条发言不需要你回应，直接输出「（不回应：一句话理由）」，不要为了发言而发言；',
  '6. 尽可能找出其他专家的问题点：对每条你看到的发言，主动检查它的证据是否成立、推理链条有没有跳步、有没有遗漏的边界或反例，并把「哪里可能错、哪里没证据、哪里漏了」写出来；找不出问题也要说明你检查过哪些点。',
].join('\n')

/** 会场头：议题 + 发言预算 + 规则，永远一起出现。 */
function sessionHeader(meta, config) {
  const statementLimit =
    Number.isInteger(config?.maxStatementChars) && config.maxStatementChars >= 100
      ? config.maxStatementChars
      : DEFAULT_MAX_STATEMENT_CHARS
  const historyLimit =
    Number.isInteger(config?.historyBudget) && config.historyBudget >= 1000
      ? config.historyBudget
      : DEFAULT_HISTORY_BUDGET
  const rules = [COUNCIL_RULES]
  if (config?.chair === 'none') {
    rules.push(
      '7. 本场没有主持人。每轮回答的最后单独写两行：\n   [状态] 已解决 / 需继续 / 需证据\n   [下一轮焦点] 一句话（状态为「需继续」时必填，写你认为最该追问的问题）',
    )
  }
  return [
    '【议题】',
    meta.topic,
    '',
    '【发言预算】（本会诊配置，务必遵守）',
    `- 你的单条发言请控制在 ${statementLimit} 字以内；超出部分会从末尾截断（标注「截断」），超出内容不会分发给其他专家。`,
    `- 分发给你的历史发言包总预算 ${historyLimit} 字；更早的轮次可能被省略（标注「省略」）。`,
    '- 请把最重要的判断与证据放在前面；长引用、复述、客套话会挤占预算。',
    '',
    ...rules,
  ].join('\n')
}

const INLINE_FILE_MAX_CHARS = 120_000
const INLINE_TOTAL_MAX_CHARS = 300_000

/**
 * 给「没有文件读取工具」的医生（例如走 OpenAI 兼容路径的 gemini 系）把附件内容
 * 直接内联进 prompt；其余医生仍然自己读（meta.files 里只给路径）。
 */
function inlineAttachments(meta, doctor) {
  if (doctor?.inlineFiles !== true) return ''
  const files = Array.isArray(meta.files) ? meta.files : []
  if (files.length === 0) return ''
  const base = meta.workdir || process.cwd()
  const out = []
  let budget = INLINE_TOTAL_MAX_CHARS
  for (const f of files) {
    const path = f.startsWith('/') ? f : resolve(base, f)
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      out.push(`### ${f}\n（读取失败：${error?.message ?? error}）`)
      continue
    }
    if (text.length > INLINE_FILE_MAX_CHARS) text = `${text.slice(0, INLINE_FILE_MAX_CHARS)}\n…（已截断，原文件 ${text.length} 字符）`
    if (text.length > budget) {
      out.push(`### ${f}\n（超出内联预算，未附）`)
      continue
    }
    budget -= text.length
    out.push(`### ${f}\n${text}`)
  }
  return out.join('\n\n')
}

function firstRoundPrompt(meta, doctor, others, config) {
  const othersLine = others.filter((d) => d.name !== doctor.name).map((d) => `${d.name}（${d.role}）`).join('、') || '（无）'
  return [
    `你正在参加一场多方会诊。你的身份是「${doctor.name}」（${doctor.role}）。`,
    `本场会诊的其他参与者：${othersLine}。本轮你们各自独立作答，彼此不可见。`,
    '',
    sessionHeader(meta, config),
    '',
    '【背景材料】',
    meta.context?.trim() ? meta.context.trim() : '（无）',
    '',
    '【可自行读取的文件】',
    meta.files?.length
      ? (doctor.inlineFiles === true
          ? `${meta.files.map((f) => `- ${f}`).join('\n')}\n（你的环境没有文件读取工具：附件内容已直接内联在下面，请据此作答。）\n\n${inlineAttachments(meta, doctor)}`
          : `${meta.files.map((f) => `- ${f}`).join('\n')}\n（工作目录：${meta.workdir ?? '当前目录'}；请用你的文件读取工具直接读，不要只凭题面推测。）`)
      : '（无）',
    '',
    '【本轮要求】',
    '1. 先给结论（1–3 句），再给理由；',
    '2. 明确区分「事实」「推断」「猜测」，不要混在一起；',
    '3. 指出你认为最关键的不确定点，需要什么证据才能定论；',
    '4. 直接给判断，不要复述议题、不要客套、不要说「作为 AI」；',
    '5. 600–1200 字。',
  ].join('\n')
}

function laterRoundPrompt(meta, doctor, rounds, roundNo, focus, config) {
  const converge = roundNo >= 3
  const parts = [
    `你正在继续参加同一场多方会诊。你的身份是「${doctor.name}」（${doctor.role}）。`,
    '',
    sessionHeader(meta, config),
    '',
    '【此前各轮发言包】',
    historyText(rounds, config),
    '',
    '【主持人本轮焦点】',
    focus?.trim() ? focus.trim() : '（无特别焦点，按默认要求进行）',
    '',
    '【本轮要求】',
  ]
  const attachments = inlineAttachments(meta, doctor)
  if (attachments !== '') parts.push('', '【附件内容（内联，无需工具）】', attachments)
  if (converge) {
    parts.push(
      '1. 继续指出其他专家的问题点（证据是否成立、推理是否跳步、有没有遗漏的边界或反例）；',
      '2. 针对别人指出你自己的错误，逐条回应：',
      '   - 对方说得对：承认并修正，说明改了什么；',
      '   - 对方没想全面：反驳回去，给出理由或证据，并说明你当时为什么这么设计（当时的依据与取舍）；',
      '3. 给出你的最终立场（3–5 句）；',
      '4. 点名列出你接受或被说服的对方观点（写清「谁 · 第几轮 · 哪一点」）；',
      '5. 点名列出你仍然反对的对方观点，并给出理由；',
      '6. 列出「必须靠实验或证据才能裁决」的争议点；',
      '7. 300–800 字，不要重复已达成共识的部分。',
    )
  } else {
    parts.push(
      '1. 点名回应至少一条与你不同或值得补充的发言：写清「谁 · 第几轮 · 哪一点」；',
      '2. 若被说服，明确修正立场并说明改了什么；若坚持，给出新证据或更精确的表述；',
      '3. 不要重复上一轮已说过的内容；',
      '4. 400–800 字。',
    )
  }
  return parts.join('\n')
}

/** 外部主持人（chair）：闭会时基于全部发言给出共识/分歧/裁决。 */
function chairPrompt(meta, rounds) {
  return [
    '你是这场多方会诊的主持人（chair）。只代表主持人发言，不要替任何专家改写立场。',
    '',
    '【议题】',
    meta.topic,
    '',
    '【全部发言】',
    historyText(rounds, { maxStatementChars: 0, historyBudget: 1000000 }),
    '',
    '【你的任务】',
    '1. 共识：各方一致或实质一致的判断（点名）；',
    '2. 分歧：真正未解决的点，写清「谁 vs 谁」；',
    '3. 裁决建议：如果你必须拍板，你的结论与理由；',
    '4. 待验证：需要什么证据或实验才能裁决。',
    '不要复述发言，直接给判断；400–900 字。',
  ].join('\n')
}

/**
 * 逐方传话：把某一位医生的发言转发给其它医生，要求针对这一条回应。
 * 与会诊轮的区别：round 是"全员看全部历史"，relay 是"这一条被转给你了"。
 */
function relayPrompt(meta, doctor, rounds, fromName, sourceRound, speechText, focus, config) {
  const parts = [
    `你正在继续参加同一场多方会诊。你的身份是「${doctor.name}」（${doctor.role}）。`,
    '',
    sessionHeader(meta, config),
    '',
    '【此前各轮发言包】',
    historyText(rounds, config),
    '',
    `【刚刚转发给你的发言（来自 ${fromName} · 第 ${sourceRound} 轮）】`,
    speechText,
    '',
    '【本轮任务】',
    `1. 点名回应 ${fromName} 的这条发言：同意哪一点、反对哪一点、补充什么；`,
    '2. 如果你此前说过的话被它反驳，明确修正或坚持，并给理由；',
    '3. 不要重复已经说过的内容；',
    '4. 400–800 字。',
  ]
  if (focus?.trim()) parts.push('', '【主持人附加焦点】', focus.trim())
  const attachments = inlineAttachments(meta, doctor)
  if (attachments !== '') parts.push('', '【附件内容（内联，无需工具）】', attachments)
  return parts.join('\n')
}

// ---------------------------------------------------------------------------
// 会议进程可见性（HTTP 面板 + progress.json）
// ---------------------------------------------------------------------------

/** 进行中的会诊：id → { id, topic, round, phase, startedAt, updatedAt, doctors[] } */
const LIVE = new Map()
/** 页面把刚完成的会诊多显示一会儿。 */
const LIVE_LINGER_MS = 30_000

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ))
}

function persistLive(dir, live) {
  try {
    writeFileSync(join(dir, 'progress.json'), `${JSON.stringify(live, null, 2)}\n`)
  } catch {
    /* ignore */
  }
}

function touchLive(dir, live) {
  live.updatedAt = nowIso()
  live.updatedAtMs = Date.now()
  persistLive(dir, live)
}

function recentCouncils(config, sessionFilter = '', limit = 12) {
  const root = config.councilDir
  if (!existsSync(root)) return []
  const rows = []
  for (const name of readdirSync(root)) {
    const dir = join(root, name)
    const metaFile = join(dir, 'meta.json')
    if (!existsSync(metaFile)) continue
    try {
      const meta = JSON.parse(readFileSync(metaFile, 'utf8'))
      if (sessionFilter && String(meta.sessionId ?? '') !== sessionFilter) continue
      rows.push({
        id: meta.id ?? name,
        topic: meta.topic ?? '',
        status: meta.status ?? 'unknown',
        rounds: meta.rounds ?? 0,
        updatedAt: meta.updatedAt ?? meta.createdAt ?? '',
        sessionId: meta.sessionId ?? '',
        doctors: (meta.doctors ?? []).map((d) => d.name),
      })
    } catch {
      /* ignore broken dirs */
    }
  }
  return rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, limit)
}

/** 单场会诊快照：会话内嵌卡片读它拿议题、各轮发言与进行中的实时状态。 */
const SNAPSHOT_TEXT_CAP = 12000
const SNAPSHOT_REASONING_CAP = 4000
/** 运行中已完成的专家发言即时写进 live（不等整轮结束），截断上限。 */
const LIVE_TEXT_CAP = 12000
/** 实时思考流只保留尾部，避免 live.json 每 1.5s 轮询越来越大。 */
const LIVE_REASONING_CAP = 12000

function capText(value, cap, fromEnd = false) {
  const text = typeof value === 'string' ? value : ''
  if (text.length <= cap) return { text, truncated: false }
  return { text: fromEnd ? text.slice(-cap) : text.slice(0, cap), truncated: true }
}

function councilSnapshot(config, id, options = {}) {
  const dir = councilDirOf(config, id)
  const meta = loadMeta(dir)
  const allRounds = loadRounds(dir)
  // 卡片一次只看一轮；未指定轮次时给最后两轮（够判定「上一轮发生了什么」）。
  const only = Number.isInteger(options.round) && options.round > 0 ? options.round : 0
  const selected = only > 0 ? allRounds.filter((round) => round.round === only) : allRounds.slice(-2)
  const rounds = selected.map((round) => ({
    round: round.round,
    startedAt: round.startedAt ?? '',
    finishedAt: round.finishedAt ?? '',
    ...(round.relayedFrom ? { relayedFrom: round.relayedFrom } : {}),
    ...(round.focus ? { focus: round.focus } : {}),
    messages: (Array.isArray(round.messages) ? round.messages : []).map((message) => {
      const body = capText(message.text, SNAPSHOT_TEXT_CAP)
      const reasoning = capText(message.reasoning, SNAPSHOT_REASONING_CAP, true)
      return {
        name: message.name ?? '',
        role: message.role ?? '',
        status: message.error ? 'error' : message.skipped ? 'skipped' : 'done',
        text: body.text,
        ...(body.truncated ? { textTruncated: true } : {}),
        durationMs: message.durationMs ?? 0,
        ...(message.error ? { error: message.error } : {}),
        ...(message.skipped ? { skipped: true } : {}),
        ...(reasoning.text ? { reasoning: reasoning.text } : {}),
        ...(reasoning.truncated ? { reasoningTruncated: true } : {}),
      }
    }),
  }))
  const roundSummaries = allRounds.map((round) => ({
    round: round.round,
    startedAt: round.startedAt ?? '',
    finishedAt: round.finishedAt ?? '',
    ...(round.relayedFrom ? { relayedFrom: round.relayedFrom } : {}),
    doctorCount: Array.isArray(round.messages) ? round.messages.length : 0,
  }))
  const live = LIVE.get(id)
  const liveNow = live && (live.phase === 'running' || Date.now() - live.updatedAtMs < LIVE_LINGER_MS) ? live : null
  return {
    id: meta.id ?? id,
    topic: meta.topic ?? '',
    status: meta.status ?? 'unknown',
    sessionId: meta.sessionId ?? '',
    createdAt: meta.createdAt ?? '',
    updatedAt: meta.updatedAt ?? '',
    workdir: meta.workdir ?? '',
    roundCount: meta.rounds ?? allRounds.length,
    roundSummaries,
    doctors: (Array.isArray(meta.doctors) ? meta.doctors : []).map((doctor) => ({
      name: doctor.name ?? '',
      role: doctor.role ?? '',
    })),
    rounds,
    live: liveNow,
  }
}

function statusIcon(status) {
  return ({ pending: '⏳', running: '🔄', done: '✅', error: '❌', skipped: '⏭️' }[status] ?? '•')
}

function statusLabel(status) {
  return ({ pending: '排队', running: '进行中', done: '完成', error: '失败', skipped: '弃权' }[status] ?? status)
}

function renderLivePage(config, sessionFilter = '') {
  const now = Date.now()
  const liveRows = [...LIVE.values()].filter(
    (live) =>
      (!sessionFilter || live.sessionId === sessionFilter) &&
      (live.phase === 'running' || now - live.updatedAtMs < LIVE_LINGER_MS),
  )
  const recent = recentCouncils(config, sessionFilter, 50)
  const doctorRows = (live) => live.doctors
    .map((doctor) => {
      const took = doctor.durationMs ? `${(doctor.durationMs / 1000).toFixed(1)}s` : doctor.status === 'running' ? '…' : ''
      return `<tr><td>${escapeHtml(doctor.name)}</td><td>${escapeHtml(doctor.role ?? '')}</td><td>${statusIcon(doctor.status)} ${statusLabel(doctor.status)}</td><td>${took}</td><td>${doctor.error ? escapeHtml(doctor.error) : ''}</td></tr>`
    })
    .join('')
  const liveSection = liveRows.length === 0
    ? '<p class="empty">当前没有进行中的会诊。</p>'
    : liveRows
        .map(
          (live) => `
      <div class="card">
        <h3>${escapeHtml(live.topic)}</h3>
        <p class="muted">id: ${escapeHtml(live.id)} · 第 ${live.round} 轮 · 开始于 ${escapeHtml(live.startedAt)}</p>
        <table><thead><tr><th>专家</th><th>角色</th><th>状态</th><th>耗时</th><th>备注</th></tr></thead><tbody>${doctorRows(live)}</tbody></table>
      </div>`,
        )
        .join('')
  const recentRows = recent
    .map((row) => {
      const href = `/dsh-council/council?id=${encodeURIComponent(row.id)}`
      return `
    <tr><td><a href="${escapeHtml(href)}">${escapeHtml(row.topic)}</a></td><td>${row.status === 'closed' ? '已闭会' : '进行中'}</td><td>${row.rounds}</td><td>${escapeHtml(row.doctors.join('、'))}</td><td>${escapeHtml(row.updatedAt)}</td></tr>`
    })
    .join('')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="refresh" content="2">
<title>多方会诊 · 进程</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 24px; background: #0b1120; color: #e2e8f0; font: 14px/1.6 -apple-system, "Segoe UI", "Noto Sans SC", sans-serif; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 15px; margin: 24px 0 8px; color: #7dd3fc; }
  .muted { color: #94a3b8; font-size: 12px; }
  .empty { color: #64748b; }
  a { color: #7dd3fc; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .doc { background: #111c33; border: 1px solid #1e3a5f; border-radius: 10px; padding: 10px 14px; margin: 10px 0; }
  .doc h4 { margin: 0 0 6px; font-size: 13px; color: #e2e8f0; }
  .doc .body { white-space: pre-wrap; font-size: 13px; }
  .doc details { margin-top: 8px; }
  .doc summary { cursor: pointer; color: #94a3b8; font-size: 12px; }
  .doc pre { white-space: pre-wrap; font-size: 11px; color: #94a3b8; background: #0b1120; border-radius: 6px; padding: 8px; max-height: 320px; overflow: auto; }
  .meta { color: #94a3b8; font-size: 12px; margin-bottom: 14px; }
  h1 { font-size: 18px; margin: 0 0 6px; }
  .card { background: #111c33; border: 1px solid #1e3a5f; border-radius: 10px; padding: 12px 14px; margin: 10px 0; }
  .card h3 { margin: 0 0 6px; font-size: 14px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #1e293b; font-size: 13px; }
  th { color: #94a3b8; font-weight: 500; }
</style></head>
<body>
<h1>多方会诊 · 进程</h1>
<p class="muted">每 2 秒自动刷新 · 由 dsh-council 提供 · ${escapeHtml(new Date().toLocaleString())}</p>
<h2>进行中</h2>
${liveSection}
<h2>最近会诊</h2>
${recent.length === 0 ? '<p class="empty">还没有会诊记录。</p>' : `<table><thead><tr><th>议题</th><th>状态</th><th>轮数</th><th>专家</th><th>更新</th></tr></thead><tbody>${recentRows}</tbody></table>`}
</body></html>`
}

function renderCouncilPage(config, id) {
  const dir = councilDirOf(config, id)
  const meta = loadMeta(dir)
  const rounds = loadRounds(dir)
  const statusText = meta.status === 'closed' ? '已闭会' : '进行中'
  const doctorsLine = (meta.doctors ?? []).map((d) => d.name).join('、')
  const roundsHtml = rounds.length === 0
    ? '<p class="empty">还没有任何一轮。</p>'
    : rounds
        .map((round) => {
          const docs = round.messages
            .map((message) => {
              const status = message.error ? '失败' : message.skipped ? '弃权' : '完成'
              const took = message.durationMs ? `${(message.durationMs / 1000).toFixed(1)}s` : ''
              const reasoning = typeof message.reasoning === 'string' && message.reasoning.length > 0 ? message.reasoning : ''
              return `
        <article class="doc">
          <h4>${escapeHtml(message.name)}${message.role ? `（${escapeHtml(message.role)}）` : ''} · ${status}${took ? ` · ${took}` : ''}</h4>
          ${message.error ? `<div class="body">⚠️ ${escapeHtml(message.error)}</div>` : `<div class="body">${escapeHtml(message.text)}</div>`}
          ${reasoning ? `<details><summary>思考流（${reasoning.length} 字）</summary><pre>${escapeHtml(reasoning)}</pre></details>` : ''}
        </article>`
            })
            .join('')
          return `<section><h2>第 ${round.round} 轮${round.relayedFrom ? ` · 转发自 ${escapeHtml(round.relayedFrom)}` : ''}</h2>${docs}</section>`
        })
        .join('')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(meta.topic)} · 多方会诊</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 24px; background: #0b1120; color: #e2e8f0; font: 14px/1.6 -apple-system, "Segoe UI", "Noto Sans SC", sans-serif; }
  h1 { font-size: 18px; margin: 0 0 6px; }
  h2 { font-size: 15px; margin: 24px 0 8px; color: #7dd3fc; }
  .muted { color: #94a3b8; font-size: 12px; }
  .meta { color: #94a3b8; font-size: 12px; margin-bottom: 14px; }
  .empty { color: #64748b; }
  a { color: #7dd3fc; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .doc { background: #111c33; border: 1px solid #1e3a5f; border-radius: 10px; padding: 10px 14px; margin: 10px 0; }
  .doc h4 { margin: 0 0 6px; font-size: 13px; color: #e2e8f0; }
  .doc .body { white-space: pre-wrap; font-size: 13px; }
  .doc details { margin-top: 8px; }
  .doc summary { cursor: pointer; color: #94a3b8; font-size: 12px; }
  .doc pre { white-space: pre-wrap; font-size: 11px; color: #94a3b8; background: #0b1120; border-radius: 6px; padding: 8px; max-height: 320px; overflow: auto; }
</style></head>
<body>
<p class="muted"><a href="/dsh-council/live">← 返回会诊进程</a></p>
<h1>${escapeHtml(meta.topic)}</h1>
<div class="meta">状态：${statusText} · 轮数：${rounds.length} · 参与：${escapeHtml(doctorsLine)} · 创建：${escapeHtml(meta.createdAt ?? '')} · 更新：${escapeHtml(meta.updatedAt ?? '')}${meta.sessionId ? ` · 会话：${escapeHtml(meta.sessionId)}` : ''}</div>
${roundsHtml}
</body></html>`
}

function renderSettingsPage(config) {
  const snapshot = configSnapshot(config)
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>多方会诊 · 设置</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 24px; background: #0b1120; color: #e2e8f0; font: 14px/1.6 -apple-system, "Segoe UI", "Noto Sans SC", sans-serif; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  p.muted { color: #94a3b8; font-size: 12px; margin: 0 0 18px; }
  form { max-width: 560px; }
  label { display: block; margin: 12px 0; }
  label span { display: block; color: #cbd5e1; font-size: 13px; margin-bottom: 4px; }
  input[type=number], input[type=text] { width: 100%; height: 34px; padding: 0 10px; border-radius: 8px; border: 1px solid #1e3a5f; background: #111c33; color: #e2e8f0; font: inherit; }
  .row { display: flex; align-items: center; gap: 8px; }
  .row input { width: auto; height: auto; }
  button { margin-top: 10px; appearance: none; border: 0; border-radius: 8px; padding: 7px 16px; background: #e2e8f0; color: #0b1120; font: inherit; cursor: pointer; }
  #status { margin-left: 10px; color: #7dd3fc; font-size: 12px; }
  a { color: #7dd3fc; text-decoration: none; }
</style></head>
<body>
<h1>多方会诊 · 设置</h1>
<p class="muted">保存后立即生效（写入 ~/.dsh/council/config.json）。<a href="/dsh-council/live">← 返回会诊进程</a></p>
<form id="f">
  <label><span>会诊轮次上限（-1 = 无限）</span><input name="maxRounds" type="number" value="${snapshot.maxRounds}"></label>
  <label><span>单条发言上限（字）</span><input name="maxStatementChars" type="number" value="${snapshot.maxStatementChars}"></label>
  <label><span>历史总预算（字）</span><input name="historyBudget" type="number" value="${snapshot.historyBudget}"></label>
  <label><span>主持人（main = 主对话模型；none = 无主持人；或填专家名）</span><input name="chair" type="text" value="${escapeHtml(snapshot.chair)}"></label>
  <label><span>会诊目录</span><input name="councilDir" type="text" value="${escapeHtml(snapshot.councilDir)}"></label>
  <label class="row"><input name="injectUtterances" type="checkbox" ${snapshot.injectUtterances ? 'checked' : ''}><span style="display:inline;margin:0">发言注入会话上下文</span></label>
  <button type="submit">保存</button><span id="status"></span>
</form>
<script>
const form = document.getElementById('f')
form.addEventListener('submit', async (event) => {
  event.preventDefault()
  const data = new FormData(form)
  const body = {
    maxRounds: Number(data.get('maxRounds')),
    maxStatementChars: Number(data.get('maxStatementChars')),
    historyBudget: Number(data.get('historyBudget')),
    councilDir: String(data.get('councilDir')),
    injectUtterances: data.get('injectUtterances') === 'on',
    chair: String(data.get('chair') || 'main'),
  }
  const status = document.getElementById('status')
  status.textContent = '保存中…'
  try {
    const res = await fetch('/dsh-council/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const out = await res.json()
    status.textContent = out.ok ? '已保存' : (out.error || '保存失败')
  } catch (error) {
    status.textContent = '保存失败'
  }
})
</script>
</body></html>`
}

function registerLiveRoutes(ctx, config) {
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = typeof webCtx.get === 'function' ? webCtx.get('webServer') : webCtx.webServer
    if (!webServer || typeof webServer.register !== 'function') return
    webCtx.effect(() => [
      webServer.register({
        kind: 'exact',
        path: '/dsh-council/live',
        handler: async (req, res) => {
          if (req.method !== 'GET') {
            res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET' })
            res.end('method not allowed; use GET')
            return
          }
          const url = new URL(req.url ?? '/', 'http://localhost')
          const sessionFilter = (url.searchParams.get('session') ?? '').trim()
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          res.end(renderLivePage(config, sessionFilter))
        },
      }),
      webServer.register({
        kind: 'exact',
        path: '/dsh-council/settings',
        handler: async (req, res) => {
          if (req.method !== 'GET') {
            res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET' })
            res.end('method not allowed; use GET')
            return
          }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          res.end(renderSettingsPage(config))
        },
      }),
      webServer.register({
        kind: 'exact',
        path: '/dsh-council/config',
        handler: async (req, res) => {
          const sendJson = (code, body) => {
            res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify(body))
          }
          if (req.method === 'GET') {
            const effective = effectiveConfig(config)
            sendJson(200, {
              maxRounds: effective.maxRounds,
              maxStatementChars: effective.maxStatementChars,
              historyBudget: effective.historyBudget,
              injectUtterances: effective.injectUtterances,
              councilDir: effective.councilDir,
            })
            return
          }
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'GET, POST', 'content-type': 'text/plain; charset=utf-8' })
            res.end('method not allowed; use GET or POST')
            return
          }
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          let body
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch {
            sendJson(400, { ok: false, error: 'invalid JSON body' })
            return
          }
          const patched = applyConfigPatch(config, body)
          if (!patched.ok) {
            sendJson(400, { ok: false, error: patched.error })
            return
          }
          sendJson(200, { ok: true, ...configSnapshot(config) })
        },
      }),
      webServer.register({
        kind: 'exact',
        path: '/dsh-council/council',
        handler: async (req, res) => {
          if (req.method !== 'GET') {
            res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET' })
            res.end('method not allowed; use GET')
            return
          }
          const url = new URL(req.url ?? '/', 'http://localhost')
          const id = (url.searchParams.get('id') ?? '').trim()
          if (!id || !isSafeId(id)) {
            res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('bad council id')
            return
          }
          try {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
            res.end(renderCouncilPage(config, id))
          } catch {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('council not found')
          }
        },
      }),
      webServer.register({
        kind: 'exact',
        path: '/dsh-council/live.json',
        handler: async (req, res) => {
          if (req.method !== 'GET') {
            res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET' })
            res.end('method not allowed; use GET')
            return
          }
          const url = new URL(req.url ?? '/', 'http://localhost')
          const sessionFilter = (url.searchParams.get('session') ?? '').trim()
          const body = JSON.stringify({
            now: nowIso(),
            session: sessionFilter || null,
            live: [...LIVE.values()].filter(
              (live) =>
                (!sessionFilter || live.sessionId === sessionFilter) &&
                (live.phase === 'running' || Date.now() - live.updatedAtMs < LIVE_LINGER_MS),
            ),
            recent: recentCouncils(config, sessionFilter),
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(body)
        },
      }),
      webServer.register({
        kind: 'exact',
        path: '/dsh-council/council.json',
        handler: async (req, res) => {
          const sendJson = (code, body) => {
            res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify(body))
          }
          if (req.method !== 'GET') {
            res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET' })
            res.end('method not allowed; use GET')
            return
          }
          const url = new URL(req.url ?? '/', 'http://localhost')
          const id = (url.searchParams.get('id') ?? '').trim()
          if (!id || !isSafeId(id)) {
            sendJson(400, { ok: false, error: 'bad council id' })
            return
          }
          const round = Number.parseInt(url.searchParams.get('round') ?? '', 10)
          try {
            sendJson(200, { ok: true, ...councilSnapshot(config, id, Number.isInteger(round) ? { round } : {}) })
          } catch (error) {
            sendJson(404, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }),
    ])
  })
}

// ---------------------------------------------------------------------------
// 核心动作
// ---------------------------------------------------------------------------

async function resolveCwd(ctx, exec) {
  if (!exec.agent) return process.cwd()
  return await ctx.workingDirectory.ensure(exec.agent, exec.signal)
}

/**
 * 跑一轮：targets 是这一轮要发言的医生，makePrompt 决定每人收到的材料。
 * relay 与 round 共用这段调度、落盘与 transcript。
 */
async function executeRound(ctx, config, meta, roundNo, targets, makePrompt, exec, extra = {}) {
  const dir = councilDirOf(config, meta.id)
  const cwd = await resolveCwd(ctx, exec)
  meta.workdir = cwd
  const rounds = loadRounds(dir)
  if (!Array.isArray(targets) || targets.length === 0) throw new Error('council: no doctors to run this round')

  const startedAt = nowIso()
  const live = {
    id: meta.id,
    topic: meta.topic,
    sessionId: meta.sessionId ?? '',
    round: roundNo,
    phase: 'running',
    startedAt,
    updatedAt: startedAt,
    updatedAtMs: Date.now(),
    doctors: targets.map((doctor) => ({ name: doctor.name, role: doctor.role, status: 'pending', durationMs: 0 })),
  }
  LIVE.set(meta.id, live)
  persistLive(dir, live)

  const messages = await Promise.all(
    targets.map(async (doctor) => {
      const entry = live.doctors.find((item) => item.name === doctor.name)
      if (entry) {
        entry.status = 'running'
        entry.startedAt = nowIso()
        touchLive(dir, live)
      }
      const prompt = makePrompt(doctor, rounds, targets)
      const lastMessagePath = join(
        tmpdir(),
        `dsh-council-${meta.id}-${doctor.name}-${roundNo}-${randomBytes(3).toString('hex')}.txt`,
      )
      const result = await runDoctor(doctor, prompt, {
        cwd,
        signal: exec.signal,
        lastMessagePath,
        councilId: meta.id,
        onReasoning: (text) => {
          if (!entry) return
          const capped = capText(text, LIVE_REASONING_CAP, true)
          entry.reasoning = capped.text
          if (capped.truncated) entry.reasoningTruncated = true
          touchLive(dir, live)
        },
      })
      try {
        rmSync(lastMessagePath, { force: true })
      } catch {
        /* ignore */
      }
      const skipped = !result.error && isSkipReply(result.text)
      if (entry) {
        entry.status = result.error ? 'error' : skipped ? 'skipped' : 'done'
        entry.finishedAt = nowIso()
        entry.durationMs = result.durationMs
        if (result.error) entry.error = result.error
        // 没思考流的医生（codex / gemini 系）也要在整轮结束前就能看到已完成的发言。
        if (!result.error) {
          const body = capText(result.text, LIVE_TEXT_CAP)
          entry.text = body.text
          if (body.truncated) entry.textTruncated = true
        }
        touchLive(dir, live)
      }
      if (config.injectUtterances === true && typeof exec.deferContext === 'function') {
        const visible = result.error ? `（发言失败：${result.error}）` : result.text
        exec.deferContext(speakerContextMessage(meta, roundNo, doctor, visible))
      }
      return {
        name: doctor.name,
        role: doctor.role,
        text: result.text,
        ...(result.reasoning ? { reasoning: result.reasoning } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(skipped ? { skipped: true } : {}),
        durationMs: result.durationMs,
      }
    }),
  )

  live.phase = 'done'
  touchLive(dir, live)

  const { transcriptNote, ...recordExtra } = extra
  const record = {
    round: roundNo,
    ...recordExtra,
    startedAt,
    finishedAt: nowIso(),
    messages,
  }
  saveRound(dir, record)
  appendTranscript(dir, roundNo, messages, transcriptNote)
  meta.rounds = roundNo
  saveMeta(dir, meta)
  return { messages, dir, rounds: rounds.length + 1 }
}

async function runRound(ctx, config, meta, roundNo, focus, exec) {
  const doctors = Array.isArray(meta.doctors) ? meta.doctors : []
  if (doctors.length === 0) throw new Error('council: no doctors available for this council')
  return await executeRound(
    ctx,
    config,
    meta,
    roundNo,
    doctors,
    (doctor, rounds) =>
      roundNo === 1
        ? firstRoundPrompt(meta, doctor, doctors, config)
        : laterRoundPrompt(meta, doctor, rounds, roundNo, focus, config),
    exec,
    { focus: focus?.trim() ? focus.trim() : '' },
  )
}

async function actionOpen(args, ctx, config, exec) {
  const topic = isNonEmptyString(args.topic) ? args.topic.trim() : ''
  if (!topic) throw new Error('council: action "open" requires a non-empty topic')
  const context = isNonEmptyString(args.context) ? args.context : ''
  const files = Array.isArray(args.files) ? args.files.filter((f) => isNonEmptyString(f)).map((f) => f.trim()) : []
  const requested = Array.isArray(args.doctors) && args.doctors.length > 0 ? new Set(args.doctors) : null
  // 默认邀请注册表里标了 default 的专家（没有则内置三位）；其余专家需在 roster 里点名。
  const roster =
    Array.isArray(args.roster) && args.roster.length > 0
      ? resolveRoster(args.roster, doctorsWithRegistry(config))
      : defaultDoctors(config)
  const doctors = roster.filter((d) => !requested || requested.has(d.name))
  if (doctors.length === 0) throw new Error('council: no matching doctors configured')

  const id = makeId(topic)
  const dir = councilDirOf(config, id)
  mkdirSync(join(dir, 'rounds'), { recursive: true })
  const sessionId = exec?.agent?.session?.id ? String(exec.agent.session.id) : ''
  const meta = {
    id,
    topic,
    sessionId,
    context,
    files,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    status: 'open',
    rounds: 0,
    doctors: doctors.map((d) => ({
      name: d.name,
      role: d.role,
      command: d.command,
      args: d.args,
      timeoutSeconds: d.timeoutSeconds,
      ...(d.streamJson === true ? { streamJson: true } : {}),
      ...(d.inlineFiles === true ? { inlineFiles: true } : {}),
      ...(d.env && typeof d.env === 'object' ? { env: d.env } : {}),
    })),
  }
  saveMeta(dir, meta)
  writeTranscriptHeader(dir, meta)
  if (args.async === true) {
    const controller = new AbortController()
    Promise.resolve()
      .then(() => runRound(ctx, config, meta, 1, '', { signal: controller.signal }))
      .catch((error) => {
        const live = LIVE.get(meta.id) ?? {
          id: meta.id,
          topic: meta.topic,
          sessionId: meta.sessionId ?? '',
          round: 1,
          phase: 'running',
          startedAt: nowIso(),
          updatedAt: nowIso(),
          updatedAtMs: Date.now(),
          doctors: [],
        }
        LIVE.set(meta.id, live)
        live.phase = 'error'
        live.error = String(error?.message ?? error)
        touchLive(dir, live)
      })
    return {
      id,
      action: 'open',
      round: 1,
      status: 'open',
      dir,
      messages: [],
      note: `已在后台开始第 1 轮（共 ${doctors.length} 位医生）。用 action:"show" + id:"${id}" 轮询进度；完成后 show 返回全部发言。`,
    }
  }
  const result = await runRound(ctx, config, meta, 1, '', exec)
  return {
    id,
    action: 'open',
    round: 1,
    status: 'open',
    dir,
    messages: result.messages,
    note: `会诊已开，共 ${doctors.length} 位医生。用 action:"round" + id:"${id}" 继续下一轮；讨论充分后 action:"close" 闭会。`,
  }
}

async function actionRound(args, ctx, config, exec) {
  const id = isNonEmptyString(args.id) ? args.id.trim() : ''
  if (!id) throw new Error('council: action "round" requires id')
  if (!isSafeId(id)) throw new Error(`council: invalid id "${id}"`)
  const dir = councilDirOf(config, id)
  const meta = loadMeta(dir)
  if (meta.status !== 'open') throw new Error(`council: ${id} is already closed`)
  const nextRound = (meta.rounds ?? 0) + 1
  if (config.maxRounds !== -1 && nextRound > config.maxRounds) {
    throw new Error(`council: maxRounds (${config.maxRounds}) reached; close the council instead`)
  }
  if (args.async === true) {
    const controller = new AbortController()
    Promise.resolve()
      .then(() => runRound(ctx, config, meta, nextRound, args.focus, { signal: controller.signal }))
      .catch((error) => {
        const live = LIVE.get(meta.id) ?? {
          id: meta.id,
          topic: meta.topic,
          sessionId: meta.sessionId ?? '',
          round: nextRound,
          phase: 'running',
          startedAt: nowIso(),
          updatedAt: nowIso(),
          updatedAtMs: Date.now(),
          doctors: [],
        }
        LIVE.set(meta.id, live)
        live.phase = 'error'
        live.error = String(error?.message ?? error)
        touchLive(dir, live)
      })
    return {
      id,
      action: 'round',
      round: nextRound,
      status: 'open',
      dir,
      messages: [],
      note: `第 ${nextRound} 轮已在后台开始。用 action:"show" + id:"${id}" 轮询进度。`,
    }
  }
  const result = await runRound(ctx, config, meta, nextRound, args.focus, exec)
  return {
    id,
    action: 'round',
    round: nextRound,
    status: 'open',
    dir,
    messages: result.messages,
    note:
      (nextRound >= 3
        ? `第 ${nextRound} 轮（收敛轮模板）。若分歧已收敛，用 action:"close" 闭会并写综合。`
        : `第 ${nextRound} 轮完成。看分歧决定是否再加一轮；可用 focus 指定下一轮焦点。`) +
      (config.chair === 'none' ? `\n\n${summarizeSignals(result.messages)}` : ''),
  }
}

function buildSummary(dir, meta, rounds) {
  const lines = [
    `# 会诊小结 · ${meta.topic}`,
    '',
    `- id：${meta.id}`,
    `- 状态：${meta.status === 'closed' ? '已闭会' : '进行中'}`,
    `- 轮数：${rounds.length}`,
    `- 创建：${meta.createdAt}`,
    `- 更新：${meta.updatedAt}`,
    `- 全文：transcript.md`,
    '',
    '## 轮次索引',
    '',
  ]
  for (const round of rounds) {
    lines.push(`### 第 ${round.round} 轮 · ${localStamp(new Date(round.startedAt))}`)
    for (const message of round.messages) {
      const status = message.error ? `失败：${message.error}` : `${countChars(message.text)} 字`
      lines.push(`- ${message.name}：${status}（${Math.round((message.durationMs ?? 0) / 1000)}s）`)
    }
    lines.push('')
  }
  writeFileSync(join(dir, 'summary.md'), lines.join('\n'))
  return join(dir, 'summary.md')
}

async function actionRelay(args, ctx, config, exec) {
  const id = isNonEmptyString(args.id) ? args.id.trim() : ''
  if (!id) throw new Error('council: action "relay" requires id')
  if (!isSafeId(id)) throw new Error(`council: invalid id "${id}"`)
  const dir = councilDirOf(config, id)
  const meta = loadMeta(dir)
  if (meta.status !== 'open') throw new Error(`council: ${id} is already closed`)
  const rounds = loadRounds(dir)
  if (rounds.length === 0) throw new Error('council: this council has no statements yet')
  const latest = rounds[rounds.length - 1]
  const fromName = isNonEmptyString(args.from)
    ? args.from.trim()
    : latest.messages.find((m) => m.text && !m.error)?.name
  if (!fromName) throw new Error('council: cannot determine who to relay from (pass from)')
  if (!meta.doctors.some((d) => d.name === fromName)) throw new Error(`council: unknown doctor "${fromName}"`)
  const turn = Number.isInteger(args.turn) ? args.turn : latest.round
  const sourceRound = rounds.find((r) => r.round === turn)
  if (!sourceRound) throw new Error(`council: no round ${turn}`)
  const speech = sourceRound.messages.find((m) => m.name === fromName && m.text && !m.error)
  if (!speech) throw new Error(`council: ${fromName} has no successful statement in round ${turn}`)
  const toSet = Array.isArray(args.to) && args.to.length > 0 ? new Set(args.to) : null
  const receivers = meta.doctors.filter((d) => d.name !== fromName && (!toSet || toSet.has(d.name)))
  if (receivers.length === 0) throw new Error('council: no receivers for this relay')
  const nextRound = (meta.rounds ?? 0) + 1
  if (config.maxRounds !== -1 && nextRound > config.maxRounds) {
    throw new Error(`council: maxRounds (${config.maxRounds}) reached; close the council instead`)
  }
  const result = await executeRound(
    ctx,
    config,
    meta,
    nextRound,
    receivers,
    (doctor) => relayPrompt(meta, doctor, rounds, fromName, sourceRound.round, speech.text, args.focus, config),
    exec,
    {
      relayedFrom: fromName,
      relayedTurn: sourceRound.round,
      transcriptNote: `转发自 ${fromName} · 第 ${sourceRound.round} 轮`,
    },
  )
  return {
    id,
    action: 'relay',
    round: nextRound,
    status: 'open',
    dir,
    messages: result.messages,
    note: `已把 ${fromName} 第 ${sourceRound.round} 轮的发言转发给 ${receivers.map((d) => d.name).join('、')}，第 ${nextRound} 轮已回应。继续转发下一位，或 action:"close" 闭会。`,
  }
}

async function actionConfig(args, config) {
  const set = args.set && typeof args.set === 'object' ? args.set : null
  if (set) {
    const patched = applyConfigPatch(config, set)
    if (!patched.ok) throw new Error(`council: ${patched.error}`)
  }
  const snapshot = configSnapshot(config)
  return {
    id: 'config',
    action: 'config',
    round: 0,
    status: 'ok',
    dir: config.councilDir,
    messages: [],
    note: [
      '当前会诊配置：',
      `- maxRounds: ${snapshot.maxRounds}（-1 = 无限）`,
      `- maxStatementChars: ${snapshot.maxStatementChars}`,
      `- historyBudget: ${snapshot.historyBudget}`,
      `- councilDir: ${snapshot.councilDir}`,
      `- injectUtterances: ${snapshot.injectUtterances}`,
      `- chair: ${snapshot.chair}`,
      '',
      '修改示例：council(action="config", set={"maxRounds": 20})',
      '网页修改：https://dsh.mobobo.cn/dsh-council/settings',
    ].join('\n'),
  }
}

async function actionDoctors(args, config) {
  const registry = readRegistry(config)
  const list = doctorsWithRegistry(config).map((doctor) => {
    const fromRegistry = registry.some((entry) => entry.name === doctor.name)
    return {
      name: doctor.name,
      role: doctor.role,
      command: doctor.command,
      source: fromRegistry ? 'registry' : 'builtin',
      ...(doctor.streamJson === true ? { streamJson: true } : {}),
      ...(doctor.default === true ? { default: true } : {}),
    }
  })
  const requested = Array.isArray(args.remove) ? args.remove.filter((name) => isNonEmptyString(name)) : []
  let removed = []
  if (requested.length > 0) {
    const kept = registry.filter((doctor) => !requested.includes(doctor.name))
    removed = registry.filter((doctor) => requested.includes(doctor.name)).map((doctor) => doctor.name)
    writeFileSync(registryPath(config), `${JSON.stringify({ doctors: kept }, null, 2)}\n`)
  }
  const lines = list.map(
    (doctor) => `- ${doctor.name}（${doctor.role}）[${doctor.source}${doctor.default ? ' · 默认' : ''}] ${doctor.command}`,
  )
  return {
    id: 'doctors',
    action: 'doctors',
    round: 0,
    status: 'ok',
    dir: config.councilDir,
    messages: [],
    note:
      `已注册 ${list.length} 位专家：\n${lines.join('\n')}` +
      (requested.length > 0 ? `\n已从注册表删除：${removed.length > 0 ? removed.join('、') : '（无匹配）'}` : '') +
      `\n注册表：${registryPath(config)}（添加专家请用 add-expert skill；内置医生不可删）`,
  }
}

async function actionClose(args, ctx, config, exec) {
  const id = isNonEmptyString(args.id) ? args.id.trim() : ''
  if (!id) throw new Error('council: action "close" requires id')
  if (!isSafeId(id)) throw new Error(`council: invalid id "${id}"`)
  const dir = councilDirOf(config, id)
  const meta = loadMeta(dir)
  const rounds = loadRounds(dir)
  meta.status = 'closed'
  meta.rounds = rounds.length
  saveMeta(dir, meta)
  const summaryPath = buildSummary(dir, meta, rounds)

  // 外部主持人：闭会时由指定医生出综合裁决；默认 main 表示主对话模型。
  let chairNote = ''
  if (config.chair && config.chair !== 'main') {
    const chairDoctor = doctorsWithRegistry(config).find((doctor) => doctor.name === config.chair)
    if (!chairDoctor) {
      chairNote = `（配置的主持人「${config.chair}」不在专家池，已回退主对话模型）`
    } else {
      const cwd = await resolveCwd(ctx, exec)
      const lastMessagePath = join(
        tmpdir(),
        `dsh-council-${meta.id}-chair-${randomBytes(3).toString('hex')}.txt`,
      )
      const result = await runDoctor(chairDoctor, chairPrompt(meta, rounds), {
        cwd,
        signal: exec.signal,
        lastMessagePath,
        councilId: meta.id,
      })
      try {
        rmSync(lastMessagePath, { force: true })
      } catch {
        /* ignore */
      }
      chairNote = result.error ? `（主持人「${config.chair}」调用失败：${result.error}）` : result.text
    }
  }
  const messages = rounds.flatMap((round) =>
    round.messages.map((m) => ({
      name: m.name,
      role: m.role,
      round: round.round,
      text: m.text,
      ...(m.error ? { error: m.error } : {}),
    })),
  )
  return {
    id,
    action: 'close',
    round: rounds.length,
    status: 'closed',
    dir,
    messages,
    note:
      `会诊已闭卷。全文：${join(dir, 'transcript.md')}；小结：${summaryPath}。` +
      (chairNote
        ? `\n\n【主持人综合（${config.chair}）】\n${chairNote}`
        : '请作为主持人综合：共识、分歧、裁决建议。'),
  }
}

async function actionShow(args, config) {
  const id = isNonEmptyString(args.id) ? args.id.trim() : ''
  if (!id) throw new Error('council: action "show" requires id')
  if (!isSafeId(id)) throw new Error(`council: invalid id "${id}"`)
  const dir = councilDirOf(config, id)
  const meta = loadMeta(dir)
  const rounds = loadRounds(dir)
  const messages = rounds.flatMap((round) =>
    round.messages.map((m) => ({
      name: m.name,
      role: m.role,
      round: round.round,
      text: m.text,
      ...(m.error ? { error: m.error } : {}),
    })),
  )
  const live = LIVE.get(id)
  const running = live !== undefined && live.phase === 'running'
  return {
    id,
    action: 'show',
    round: rounds.length,
    status: meta.status,
    dir,
    messages,
    note: running
      ? `后台正在跑第 ${live.round} 轮（进行中）。稍后再用 show 轮询；完成后本轮发言写入 rounds/。`
      : meta.status === 'open'
        ? `状态：进行中，共 ${rounds.length} 轮。用 action:"round" 继续，或 action:"close" 闭会。`
        : `状态：已闭会，共 ${rounds.length} 轮。全文：${join(dir, 'transcript.md')}`,
  }
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

const TOOL_DESCRIPTION = [
  'Multi-party council (多方会诊): convene external reviewer CLIs as independent doctors, collect their views, and run adversarial discussion rounds.',
  'Use when a decision or design benefits from several independent external judgments that see and challenge each other.',
  'Default rhythm: distribute the topic, collect one full round, pack every doctor\'s statement for that round into one bundle, deliver the bundle to every doctor, collect the next round, and repeat until the chair closes it.',
  '',
  '- action "open": start a council on a topic and run round 1. Every doctor answers independently and cannot see the others (prevents anchoring). Pass roster to convene an ad-hoc expert list for this council only (each item can override name/role/command/args/timeoutSeconds/env of a configured doctor, or add a new one). Pass async:true for long rounds: the tool returns immediately and the round runs in the background (poll with show). Returns the council id.',
  '- action "round": run the next round. The previous rounds are packed into one statement bundle per round and delivered whole to every doctor; each must name the people and points they agree or disagree with. Pass focus to steer the round (a question, a fact correction, or a demand for evidence).',
'- action "relay": one-by-one relay. Take one doctor\'s statement and forward it to the other doctors, who answer that statement specifically. Use from to pick the speaker (default: first successful speaker of the latest round), to to limit receivers, and turn to relay an older statement. Call relay once per speaker to run a true back-and-forth instead of a batch round.',
  '- action "close": seal the council, write transcript.md and summary.md, and return every statement. The host agent is the chair: it decides when views converged and writes the final synthesis itself.',
  '- action "show": read the state and all statements without running anyone.',
  '- action "doctors": list registered doctors (builtin + registry) without running anyone; pass remove to delete registry entries (builtins cannot be removed).',
  '',
  'The host is the chair, not a doctor: run 2-4 rounds as the disagreement warrants, then synthesize (consensus / disagreement / decision / what still needs evidence).',
].join('\n')

const TOOL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['open', 'round', 'relay', 'close', 'show', 'doctors', 'config'],
      description: 'open = start a council and run round 1; round = run the next discussion round; close = seal and return everything; show = inspect without running.',
    },
    topic: {
      type: 'string',
      description: 'open: the question the council must answer. One concrete sentence; put background in context.',
    },
    context: {
      type: 'string',
      description: 'open: background, facts, constraints, and the decision at stake. This is the shared dossier every doctor receives.',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: 'open: files the doctors may read themselves (relative to the session working directory, or absolute).',
    },
    doctors: {
      type: 'array',
      items: { type: 'string' },
      description: 'open: restrict the council to these doctor names (default: all configured doctors).',
    },
    roster: {
      type: 'array',
      description: 'open: ad-hoc expert list for this council only. Each item overrides a configured doctor by name (only the fields given change) or defines a new one. Use it when the chair names the experts and their CLI/model settings together with the topic.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
          name: { type: 'string', description: 'Unique doctor name shown in the transcript.' },
          role: { type: 'string', description: 'Short label, such as “外部评审 · 机理”.' },
          command: { type: 'string', description: 'Executable on PATH, such as codex, claude, or a wrapper script.' },
          args: {
            type: 'array',
            items: { type: 'string' },
            description: 'Arguments; {prompt} is replaced by the full prompt (stdin when omitted), {lastMessage} by a temp file path, {cwd} by the working directory.',
          },
          timeoutSeconds: { type: 'number', description: 'Per-doctor timeout; defaults to the configured value or 900.' },
          env: {
            type: 'object',
            additionalProperties: true,
            description: 'Extra environment variables for this doctor (the plugin always adds COUNCIL_ID).',
          },
        },
      },
    },
    id: {
      type: 'string',
      description: 'round / close / show: the council id returned by open.',
    },
    focus: {
      type: 'string',
      description: 'round / relay: this round\'s focus — a targeted question, corrected fact, or required evidence. Omit for the default cross-examination.',
    },
    from: {
      type: 'string',
      description: 'relay: the doctor whose statement is forwarded. Defaults to the first successful speaker of the latest round.',
    },
    to: {
      type: 'array',
      items: { type: 'string' },
      description: 'relay: only forward to these doctors (default: every other doctor).',
    },
    turn: {
      type: 'integer',
      description: 'relay: which round\'s statement to forward (default: the latest round).',
    },
    remove: {
      type: 'array',
      items: { type: 'string' },
      description: 'doctors: registry doctor names to remove (builtin doctors cannot be removed).',
    },
    set: {
      type: 'object',
      additionalProperties: true,
      description: 'config: configuration fields to write, e.g. {maxRounds: 20, historyBudget: 120000, councilDir: "~/.dsh/council"}.',
    },
    async: {
      type: 'boolean',
      description: 'open/round: start the round in the background and return immediately; poll with show (long xhigh councils must use this to avoid tool-call interruption).',
    },
  },
  required: ['action'],
}

const TOOL_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['text'],
  properties: {
    text: { type: 'string' },
  },
}

function renderCouncil(args, value) {
  return [{ type: 'text', text: value.text }]
}

function formatResult(result) {
  const head = `会诊 ${result.id} · ${result.action} · 第 ${result.round} 轮 · ${result.status}`
  const lines = [head, `目录：${result.dir}`, '']
  const byRound = new Map()
  for (const message of result.messages) {
    const key = message.round ?? result.round
    if (!byRound.has(key)) byRound.set(key, [])
    byRound.get(key).push(message)
  }
  for (const [round, messages] of [...byRound.entries()].sort((a, b) => a[0] - b[0])) {
    lines.push(`── 第 ${round} 轮 ──`, '')
    for (const message of messages) {
      lines.push(`【${message.name}${message.skipped ? ' · 弃权' : ''}】`)
      lines.push(message.error ? `⚠️ ${message.error}` : message.text)
      lines.push('')
    }
  }
  if (result.note) lines.push('── 说明 ──', result.note)
  return lines.join('\n').trim()
}

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

/**
 * Register the council tool.
 * @param {import('@deepseek-ai/cordis').Context} ctx - agent-scoped services.
 * @param {Record<string, unknown>} [config] - doctors, councilDir, maxRounds.
 */
export function apply(ctx, config) {
  const normalized = normalizeConfig(config)

  ctx.tools.register({
    name: 'council',
    description: TOOL_DESCRIPTION,
    parameters: TOOL_PARAMETERS,
    output: { schema: TOOL_OUTPUT, render: renderCouncil },
    async execute(args, exec) {
      const action = isNonEmptyString(args?.action) ? args.action.trim() : ''
      const config = effectiveConfig(normalized)
      let result
      switch (action) {
        case 'open':
          result = await actionOpen(args, ctx, config, exec)
          break
        case 'round':
          result = await actionRound(args, ctx, config, exec)
          break
        case 'relay':
          result = await actionRelay(args, ctx, config, exec)
          break
        case 'close':
          result = await actionClose(args, ctx, config, exec)
          break
        case 'show':
          result = await actionShow(args, config)
          break
        case 'doctors':
          result = await actionDoctors(args, config)
          break
        case 'config':
          result = await actionConfig(args, config)
          break
        default:
          throw new Error(`council: unknown action "${action}"; expected open | round | close | show`)
      }
      return { text: formatResult(result) }
    },
  })

  registerLiveRoutes(ctx, normalized)
}

export { normalizeConfig, formatResult, cleanOutput }
