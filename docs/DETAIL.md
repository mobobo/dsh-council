# 多方会诊（dsh-council）

## 它解决什么

一个疑难问题，问一次外部模型只能得到一份看法。多方会诊让**多个外部机制同时在场**：

1. 第 1 轮：每位医生**独立**作答，彼此不可见——避免互相锚定，保留观点的多样性；
2. 第 2 轮起：每位医生拿到**全部历史发言**，必须点名回应："我同意谁的第几轮哪一点"、"我反对谁的第几点，理由是……"；
3. 第 3 轮起：自动切到**收敛模板**——继续指出其他专家的问题点；对别人指出自己的错误逐条回应（承认并修正，或反驳并说明「当时为什么这么设计」）；再给最终立场、接受的对方观点、仍然反对的观点、必须靠实验裁决的争议；
4. 主持人（宿主 agent）根据分歧程度决定跑 2–4 轮，最后写共识、分歧与裁决建议。

插件只负责"召集、并发、记录、喂历史"；**收敛判断与最终综合始终由主持人做**，不外包给任何一位医生。

## 会议进程可见（会话内卡片）

会诊是阻塞式工具调用，但进程就在对话里看得见：浏览器端把 `tool.call.toolview` 的 `council` 键注册成一张卡片（`client.js`），每次工具调用在会话流里渲染成一张卡，位置即调用发生处：

- **时刻**：卡片左上角是发起时刻（当天只显示时分秒，跨天带月-日）；
- **状态**：标题右侧是徽标（`进行中 1/2 · 2m13s` / `完成 · 45.5s` / `已闭会` / `已提交 · 后台进行`（async）/ `失败`），下一行是每位专家的状态与耗时，运行中带进度条；
- **细节**：展开按轮列发言；每位专家一完成，发言就即时写进 live 数据并在卡片里可见（不等整轮结束），有思考流的医生（claude 系）在发言下面同时显示实时思考流（末尾 2000 字）；多轮用轮次标签切换（快照的 `roundSummaries` 给出全部轮次索引，点选后按 `&round=N` 取那一轮）；底部 `完整会诊页 ↗` 指向独立页面。

数据面是宿主只读路由，不依赖前端构建；会诊本身仍是一次工具调用：

- `/dsh-council/live.json?session=<id>`：进行中会诊 + 最近会诊列表（卡片轮询它，会诊结束后自动停）；
- `/dsh-council/council.json?id=<id>`：单场快照（meta + 需要的那一轮发言 + live，`&round=N` 指定轮次），卡片展开或调用结束时读一次；
- `<council>/<id>/progress.json`：每轮进度落盘，方便 `tail` 或外部采集；
- 独立页面 `https://dsh.mobobo.cn/dsh-council/live`（每 2 秒自刷）仍然保留，供不开会话时查看。

宿主快照不可用时，卡片直接解析工具结果里的文字 transcript（`── 第 N 轮 ──` + `【专家】`），细节不丢。

**会话绑定**：每场会诊都会记录发起它的会话（`meta.json` 的 `sessionId`）。卡片只读本会话的 live 数据（`?session=`），多个会话同时开会诊时各自独立、互不串台。旧的右下角浮动窗（`shell.overlay`）已移除：它不跟会话走，分不清是哪次调用、什么时候发的。

## 会诊规则（常驻）

从 `open` 的第一条分发开始，每条发给专家的材料都以同一段「议题 + 会诊规则」开头；`round` 和 `relay` 的每一条 prompt 也原样重复这段，不依赖模型自己"记得"：

1. 只代表自己发言：针对其他专家的回复，只发表自己的意见、看法和分析结果；
2. 不替别人总结、转述、复述观点，不假装代表其他专家，也不改写他们的结论；
3. 需要引用别人时，只引用到能说明「同意/反对哪一点」为止，引用后立刻给自己的判断；
4. 不修改会诊材料或任何文件；没有依据的地方明确说「这需要验证」，不编造数字或引文；
5. 不必每轮都回应：只在自己认为有新的判断、不同意见或值得补充的分析时才发言；不需要回应时输出「（不回应：一句话理由）」，不要为了发言而发言；
6. 尽可能找出其他专家的问题点：对每条发言主动检查证据是否成立、推理有没有跳步、有没有遗漏的边界或反例，把「哪里可能错、哪里没证据、哪里漏了」写出来；找不出问题也要说明检查过哪些点。

规则也会写进 `transcript.md` 的会场头，闭会后可核对当轮生效的规则原文。

## 思考流（卡片内）

claude 系医生带 `--output-format stream-json --verbose` 时，插件解析 `thinking` 块并实时写进 live 数据；`rounds/N.json` 也会保存 `reasoning`。思考文本需要 `--thinking-display summarized`（默认 `display: updates` 不回文本，只有空 thinking + signature）；内置 fable 医生与包装脚本已带此 flag。包装脚本（如 `ask-fable-council.sh`）把该 flag 藏在脚本里时，插件按输出首行 `{"type":` 自动识别 stream-json，不依赖 roster 里显式声明。卡片展开后点某位医生即可看它正在到达的思考流（末尾 2000 字）；结束后正式发言在上、思考流在下，两者同时保留。codex 系医生的中转不返回 reasoning，卡片标注「不提供思考流」；Claude 的 thinking 通常只在 high/xhigh effort 下触发。

## 设置页：会诊轮次上限

插件在 DSH 设置页（Settings → 插件 → 多方会诊）注册一张卡片，可改三项：

- **会诊轮次上限**：`-1` 表示无限轮，正整数为上限（默认 6）；
- **单条发言上限**（`maxStatementChars`，默认 8000 字）：每条发言进发言包时的截断上限；
- **历史总预算**（`historyBudget`，默认 60000 字）：分发给医生的历史总量，超出时更早轮次标注省略；
- **主持人**（`chair`）：`main` = 主对话模型（默认）；`none` = 无主持人（专家自报收敛信号，插件汇总推进）；或填某位专家名，闭会时由它出综合裁决；
- **会诊目录**（`councilDir`）：产物落盘位置；
- **发言注入会话上下文**（`injectUtterances`）：默认关。

保存后写入固定的 `~/.dsh/council/config.json`（不随会诊目录切换而搬家），工具调用时实时读取，无需重启；也可以在 profile patch 的 config 里直接设置。

## 发言注入（默认关闭）

为保证会诊上下文纯净，插件默认**不**把发言注入会话上下文。需要时可在配置里设 `injectUtterances: true`：每条发言会作为待处理上下文注入（注意：它不会渲染成聊天消息，聊天流播报由主持人拆轮完成）。

医生主动弃权时，插件把这条记为 `skipped`（显示为「弃权」），不算失败；转述/下一轮的上下文里仍保留它，让其他专家知道「他选择了不回应」而不是「他没说话」。

## 工具用法

工具名 `council`，四个动作：

### open — 开会

```
council(action="open",
        topic="是否应该把 DSH 升级到 0.2.2-rc.5？",
        context="背景、事实、约束、当前版本、已知风险……",
        files=["/path/to/升级计划.md"],
        doctors=["sol", "astra", "fable"])
```

- `topic` 必填，一句话，具体；
- `context` 是所有医生共享的案卷；
- `files` 是医生可自行读取的材料（相对会话工作目录或绝对路径）；
- `doctors` 可只邀请部分医生，默认全部；
- `roster` 可按本场会诊临时组阁（覆盖同名配置项或新增一位），议题常带上专家名单与各自模型配置：

```
council(action="open",
        topic="……",
        roster=[
          {name:"sol",   role:"外部评审 A · 要执行细节", command:"codex",
           args:["exec","-c","model=\"gpt-6.2-sol\"","-c","model_reasoning_effort=\"xhigh\"","-o","{lastMessage}","{prompt}"],
           timeoutSeconds:900},
          {name:"haiku", role:"外部评审 B · 唱反调", command:"claude",
           args:["-p","--model","claude-haiku-4-5","--effort","low","{prompt}"]}
        ])
```

`roster` 只覆盖明确给出的字段，其余沿用同名配置项（所以只改角色/模型时不必重复写 command）。

返回 `id`、会诊目录、第 1 轮发言。医生之间互不可见。

### round — 续会

```
council(action="round", id="20261203-143000-是否升级", focus="请针对「回滚成本被低估」这一点给出证据")
```

第 N 轮会把此前各轮的发言按轮打包（每轮一个「发言包」，内含该轮所有专家的署名发言）整包发给**所有**专家，并附上本轮焦点。焦点可以是追问、事实更正、要求证据，或指定收敛。默认节奏就是「收一轮 → 打包 → 整包分发 → 再收一轮」循环。

### relay — 逐方传话

```
council(action="relay", id="……", from="sol", focus="请重点回应它的第 2 点")
council(action="relay", id="……", from="astra")
council(action="relay", id="……", from="fable")
```

- `from`：谁的发言被转发（默认取最新一轮第一个成功发言者）；
- `to`：只转给这些医生（默认除发言人外的所有人）；
- `turn`：转发哪一轮的发言（默认最新轮）；
- 每次 relay 生成一个新轮号，记录 `relayedFrom` / `relayedTurn`；
- 与 `round` 的区别：`round` 是"全员一次性看全部历史"，`relay` 是"这一条被转给你了"，更接近真实会议里主持人逐条递话。

默认节奏：`open` 收到第 1 轮 → `round` 把第 1 轮发言包整包发给所有人、收第 2 轮 → `round` 再收第 3 轮……直到收敛 → `close`。

`relay` 是可选的逐方转述模式，适合「只想让某一条被重点回应」的场合，不改变默认的发言包循环。

### close — 闭会

```
council(action="close", id="20261203-143000-是否升级")
```

封卷，写 `transcript.md` 与 `summary.md`，返回全部轮次的发言。主持人据此写综合。

### show — 查看

```
council(action="show", id="...")
```

不跑任何医生，只读状态和全部发言。

## 产物

默认落在 `~/.dsh/council/<id>/`：

```
<id>/
├── meta.json        议题、参与者、状态、轮数
├── rounds/
│   ├── 1.json       第 1 轮：每位医生的文本、耗时、错误
│   └── 2.json
├── transcript.md    人类可读全文（按轮追加）
└── summary.md       闭会时生成的轮次索引
```

## 默认医生

与 `~/dsh/ask-sol.sh`、`ask-astra.sh`、`ask-fable.sh` 同源，但走裸 CLI，因此**不会**把各脚本里写死的项目背景（Mind HEAD）带进任意议题：

| 名字 | 命令 | 模型 | 超时 |
|---|---|---|---|
| `sol` | `codex exec` | `gpt-6.2-sol`（xhigh） | 15 分钟 |
| `astra` | `codex exec` | `gpt-6.3-astra`（xhigh） | 15 分钟 |
| `fable` | `claude -p` | `claude-fable-5-2`（xhigh） | 30 分钟 |

## 配置

在 profile 的 patch 层覆盖 `config`：

```yaml
- insert:
    - id: dsh-council
      name: dsh-council
      config:
        councilDir: ~/.dsh/council   # 会诊产物目录
        maxRounds: 6                 # 轮数上限（防止失控）
        doctors:                     # 加一个机制 = 加一条
          - name: sol
            role: 外部评审 A
            command: codex
            args: ["exec", "--skip-git-repo-check", "-c", "model=\"gpt-6.2-sol\"", "-c", "model_reasoning_effort=\"xhigh\"", "-o", "{lastMessage}", "{prompt}"]
            timeoutSeconds: 900
```

- `args` 里 `{prompt}` 替换为完整发言材料；不写则从 stdin 传入；
- `{lastMessage}` 替换为临时文件路径（给 codex 的 `-o` 用，拿到干净的最后一条消息）；
- `{cwd}` 替换为本次调用的工作目录。

## 限制

- 每轮是一个**阻塞的工具调用**：医生并发执行，本轮时长由最慢者决定（xhigh 常见 3–10 分钟）。建议一次会诊控制在 2–4 轮。
- 外部 CLI 必须已登录并在 PATH 中；单医生失败只记录错误，不拖垮整轮。
- 医生只应读材料，不应改文件；prompt 中已这样要求。`claude` 默认带 `--dangerously-skip-permissions`，若安全要求更高可从配置中移除（代价是它可能读不了文件）。
- 不做自动收敛判定：是否继续、何时停，由主持人看发言后决定。
