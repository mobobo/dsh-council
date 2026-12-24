# 多方会诊使用文档

`dsh-council` 0.2.0 · DSH Web profile

## 0. 一句话

把多个外部评审 CLI（codex / claude / 任意命令）召集进同一场会诊：**各自独立发言 → 整轮打包 → 全员互评 → 主持人收敛**。主持人就是发起会诊的那个 DSH 会话里的 agent，它决定跑几轮、何时闭会、怎么综合。

## 1. 快速开始

在任意 DSH 会话里直接说：

> 开一场会诊：议题是「……」，专家用 terra 和 haiku

agent 会按 `open → round → close` 调用 `council` 工具。典型的聊天流节奏：

```
你：开一场会诊，议题……，专家……
agent：第 1 轮发言（各专家分别署名，一条普通消息）
agent：第 2 轮发言（互评）
agent：第 3 轮发言（收敛）
agent：闭会 + 主持人综合（共识 / 分歧 / 裁决建议）
```

如果想让多轮自动接续、每轮一条消息，可以让 agent 用 goal 机制跑（本会话已验证可行）。

**收敛轮（第 3 轮起）的默认要求**：继续指出其他专家的问题点；对别人指出自己的错误逐条回应——承认并修正，或反驳并说明「当时为什么这么设计」（当时的依据与取舍）；再给最终立场 / 接受 / 反对 / 待验。

## 2. 工具动作

工具名 `council`，五个动作：

| action | 作用 | 必填 |
|---|---|---|
| `open` | 开会：建会诊目录，并发跑第 1 轮（各医生互不可见） | `topic` |
| `round` | 续会：把此前各轮打包成发言包，整包发给所有医生，收下一轮 | `id` |

长会诊（xhigh）建议加 `async: true`：`open` / `round` 立即返回，本轮在后台跑，用 `show` 轮询；工具调用被中断也不会杀掉医生（后台不接中断信号）。
| `relay` | 逐方传话（可选）：把某一位的发言转发给其他人针对性回应 | `id` |
| `close` | 闭会：写 transcript/summary，返回全部发言供主持人综合 | `id` |
| `show` | 查看：不跑医生，只读状态与全部发言 | `id` |

### open 参数

- `topic`：议题，一句话，具体；
- `context`：共享案卷（背景、事实、约束、决策点）；
- `files`：医生可自行读取的文件路径（相对会话工作目录或绝对路径）；
- `doctors`：只邀请名单中的医生（默认全部）；
- `roster`：**按本场临时组阁**，每项可覆盖同名配置或新增：

```json
"roster": [
  { "name": "terra", "role": "外部评审 A",
    "command": "codex",
    "args": ["exec", "--skip-git-repo-check", "-c", "model=\"gpt-6.1-terra\"",
             "-c", "model_reasoning_effort=\"medium\"", "-o", "{lastMessage}", "{prompt}"],
    "timeoutSeconds": 600 },
  { "name": "haiku", "role": "外部评审 B",
    "command": "claude",
    "args": ["-p", "--model", "claude-haiku-4-5", "--effort", "medium", "{prompt}"],
    "timeoutSeconds": 600 }
]
```

`roster` 只覆盖明确给出的字段，其余沿用同名配置（比如只改角色/模型时不必重写 command）。名单会冻结进 `meta.json`，后续轮次沿用同一批人。

### round 参数

- `id`：会诊 id（open 返回）；
- `focus`：本轮焦点（追问、事实更正、要求证据、指定收敛），不写则走默认互评要求。
- `async`：`true` 时立即返回、后台跑本轮，用 `show` 轮询（长会诊推荐）。

医生可传环境变量：roster 里加 `env: {SESS_KEY: "..."}`；插件总会注入 `COUNCIL_ID`（会诊 id），便于脚本按会诊隔离会话。

### relay 参数（可选）

- `from`：谁的发言被转发（默认取最新一轮第一个成功发言者）；
- `to`：只转给这些医生（默认除发言人外全部）；
- `turn`：转发哪一轮的发言（默认最新轮）；
- `focus`：附加焦点。

`round` 是「全员一次看全部历史」，`relay` 是「这一条被转给你了」；默认节奏用 `round`，relay 适合只盯某一位的场合。

## 3. 默认医生与配置

内置默认三位（与 `ask-sol.sh` / `ask-astra.sh` / `ask-fable.sh` 同源，但走裸 CLI，不带各脚本写死的项目背景）：

| 名字 | 命令 | 模型 | 超时 |
|---|---|---|---|
| `sol` | `codex exec` | `gpt-6.2-sol`（xhigh） | 900s |
| `astra` | `codex exec` | `gpt-6.3-astra`（xhigh） | 900s |
| `fable` | `claude -p` | `claude-fable-5-2`（xhigh） | 1800s |

在 profile 的 patch 层覆盖：

```yaml
- insert:
    - id: dsh-council
      name: dsh-council
      config:
        councilDir: ~/.dsh/council   # 产物目录
        maxRounds: 6                 # 轮数上限
        injectUtterances: false      # 是否把发言注入会话上下文（默认 false，保持纯净）
        doctors:
          - name: terra
            role: 外部评审
            command: codex
            args: ["exec", "--skip-git-repo-check", "-c", "model=\"gpt-6.1-terra\"", "{prompt}"]
            timeoutSeconds: 600
```

`args` 模板：`{prompt}` 替换为完整材料（不写则从 stdin 送入）、`{lastMessage}` 替换为临时文件路径（给 codex 的 `-o` 用）、`{cwd}` 替换为工作目录。

> 已知模型名坑：momo 中转上 **没有 `gpt-6.2-terra`**，最新可用的 terra 是 `gpt-6.1-terra`；haiku 用 `claude-haiku-4-5`。配错会得到 `Model is not supported by any configured account`。

### 无主持人模式（chair: none）

- 规则里追加第 7 条：每轮末尾单独写 `[状态] 已解决 / 需继续 / 需证据` 与 `[下一轮焦点] 一句话`；
- 插件在每轮结束后汇总「专家收敛信号」：谁已解决、谁未解决、下一轮焦点建议；
- **严格多数**（超过半数）专家标「已解决」才建议 `close`，否则建议继续 `round`（可直接用焦点建议）；
- 主持人角色因此可以完全缺席：推进与结束都由专家信号驱动。

### 设置页（会诊轮次上限）

DSH **Settings → 插件 → 多方会诊** 里可以直接改「会诊轮次上限」：

- `-1` = 无限轮（不拦截 `round`/`relay`）；
- 正整数 = 上限（默认 6）；
- **单条发言上限**（默认 8000 字）：每条发言进发言包时的截断上限；
- **历史总预算**（默认 60000 字）：分发给医生的历史总量，超出时更早轮次标注省略；
- **主持人**（`chair`）：`main` = 主对话模型（默认）；`none` = 无主持人（专家自己报收敛信号，插件汇总推进）；或填某位专家名，闭会时由它出「主持人综合」；
- **会诊目录**：会诊产物落盘位置（默认 `~/.dsh/council`）；
- **发言注入会话上下文**：默认关；开启后每条发言会写进会话上下文（不进聊天流）。
- 修改立即生效，写入固定的 `~/.dsh/council/config.json`（运行时配置，覆盖 patch 配置），无需重启；切换会诊目录不会让配置文件跟着搬家。

也可以直接写在 profile patch 的 config 里：`maxStatementChars` / `historyBudget`。

## 4. 发言包循环

每轮结束，插件把本轮所有发言按「发言人 + 署名」打包成**第 N 轮发言包**，整包发给**所有**医生（不是只发最新一条）：

```
【此前各轮发言包】
【第 1 轮发言包】
◆ terra（外部评审 A）
……
◆ haiku（外部评审 B）
……
【第 2 轮发言包】
……
```

会议纪律和议题**逐轮重复**，不依赖模型记忆。

## 5. 常驻会议纪律（6 条）

每条发给医生的材料都以「议题 + 纪律」开头：

1. 只代表自己发言：针对其他专家的回复，只发表自己的意见、看法和分析结果；
2. 不替别人总结、转述或复述观点，不假装代表其他专家，也不改写他们的结论；
3. 需要引用别人时，只引用到能说明「同意/反对哪一点」为止，引用后立刻给自己的判断；
4. 不修改会诊材料或任何文件；没有依据的地方明确说「这需要验证」，不编造数字或引文；
5. 不必每轮都回应：只在自己认为有新的判断、不同意见或值得补充的分析时才发言；不需要回应时输出「（不回应：一句话理由）」——插件记为该医生**弃权**（不算失败）；
6. 尽可能找出其他专家的问题点：主动检查证据是否成立、推理有没有跳步、有没有遗漏的边界或反例，把「哪里可能错、哪里没证据、哪里漏了」写出来；找不出问题也要说明检查过哪些点。

## 6. 产物

默认在 `~/.dsh/council/<id>/`：

```
meta.json        议题、背景、附件、发起会话 sessionId、医生定义、状态、轮数
rounds/1.json    第 N 轮结构化发言（含耗时、错误、弃权标记）
transcript.md    人类可读全文（会场头含议题与纪律原文）
summary.md       闭会索引（轮次/字数/耗时）
progress.json    每轮实时进度（排队/进行中/完成/失败/弃权）
```

## 7. 实时进度（会话内卡片）

每次 `council` 工具调用都在会话流里渲染成一张卡片，位置就是这次调用发生的地方：

- **什么时候发的**：卡片左上角是发起时刻（当天只显示时分秒，跨天带月-日）；
- **现在什么状态**：标题右侧是状态徽标（`进行中 1/2 · 2m13s` / `完成 · 45.5s` / `已闭会` / `已提交 · 后台进行`（async）/ `失败`），下面一行是每位专家的状态与耗时，运行中还有一条进度条；
- **细节**：点卡片展开，按轮读每位专家的发言——**每位专家一完成，发言立刻可见**（不等整轮结束，codex / gemini 系没有思考流也能看结果）；有思考流的医生（claude 系）在发言下面同时显示实时思考流（末尾 2000 字）；多轮会诊用轮次标签（`第 1 轮` `第 2 轮`…）切换查看；底部 `完整会诊页 ↗` 打开独立页面看全量 transcript。

数据来源是宿主只读路由：`/dsh-council/live.json?session=<id>`（进行中 + 最近）与 `/dsh-council/council.json?id=<id>`（单场快照：meta + 需要的那一轮发言，`&round=N` 指定）。宿主快照不可用时，卡片直接解析工具结果里的文字 transcript，细节照样能读。

不依赖会话的独立页面仍在：`https://dsh.mobobo.cn/dsh-council/live`（2 秒自刷，支持 `?session=<sessionId>` 过滤）；每轮进度也会落盘到 `<会诊目录>/progress.json`。

旧的右下角浮动窗已移除——它不跟会话走，分不清是哪次调用、什么时候发的。

## 7.2 专家注册表与增删

会诊默认医生来自两层：插件配置（内置 `sol/astra/fable`）+ **注册表** `~/.dsh/council/doctors.json`（同名覆盖内置）。

- **列出**：`council(action="doctors")`——显示每位专家的名字、角色、命令与来源（`builtin` / `registry`）；
- **删除**：`council(action="doctors", remove=["terra"])`——只删注册表条目，内置医生不可删；
- **添加**：**只能走 `add-expert` skill**（自然语言「添加一个会诊专家」触发），标准流程是：写 `~/dsh/ask-<name>.sh` → 测试脚本 → 写入注册表 → 验证。

添加必须写 ask 脚本的原因：脚本化之后模型/参数/超时都可复用、可单独排障，而插件配置只负责编排。

## 7.5 思考流（卡片内）

claude 系医生（`haiku` / `fable`）的 `--output-format stream-json --verbose` 会输出 extended thinking 块；插件自动解析，把思考流写进 `rounds/N.json` 的 `reasoning` 字段，并实时更新到 live 数据。

> **要看到思考文本，必须加 `--thinking-display summarized`**：Claude Code 默认发 `thinking.display: "updates"`（`omitted` 时同样不返回文本），服务端只回空 `thinking` + 加密 `signature`；只有 `summarized` 才回「思考摘要」（实测 3×3 路径题拿到 321 字摘要）。内置 fable 医生和 `ask-fable-council.sh` 已加上该 flag。

> 如果医生是**包装脚本**（例如 `ask-fable-council.sh`，`--output-format stream-json` 藏在脚本里、roster 的 `args` 看不到），插件会从输出首行 `{"type":...` 自动识别 JSONL 流并照常解析；也可以在 roster 里显式写 `"streamJson": true`。

卡片展开后点某位医生：运行中显示它**正在流式到达的思考流**（取末尾 2000 字）；结束后**正式发言**在上、**思考流**在下，两者都保留可读。

限制（上游，不是插件问题）：
- **codex 系医生**（`terra` / `sol` / `astra`）经 momo 中转时不返回 reasoning，卡片标注「不提供思考流」；
- Claude 的 thinking 通常在 **high / xhigh** effort 下才触发，`medium` 时基本没有思考流；
- 思考流是**运行中逐步到达**的（stream-json 逐块），不是最终一次性给出。

## 8. 实操建议

- **轮数**：默认 2–4 轮。第 1 轮拿多样性，第 2 轮互评，第 3 轮收敛；连续两轮没有新判断就 `close`。
- **焦点**：每轮 `focus` 只问一件事（一个争议点、一个反例、一个决策），比"请继续讨论"有效。
- **读分歧**：看是谁先修正、谁坚持、坚持方有没有新证据；一致同意但理由不同的，往往才是真风险。
- **收敛标准**：双方立场不再变化、争议点收敛成可验证的问题、或时间预算到了。
- **成本**：xhigh 单轮可能 3–10 分钟；验证/演示用 `sol(low) + haiku(low)`，正式会诊再用高级档。
- **纯净**：`injectUtterances` 默认关；发言以「每轮一条普通消息」进聊天流（主持人拆轮实现），不占用模型上下文。

## 9. 常见问题

**Q：会诊发言为什么不在聊天流里逐条出现？**
A：DSH 聊天流只接受 user/assistant/tool 三类消息，插件不能伪造 assistant 消息；`deferContext` 注入的是待处理上下文、不是聊天气泡（默认已关闭）。当前实践是主持人每轮把发言作为一条普通消息发出来。

**Q：多个会诊同时跑会串台吗？**
A：不会。每场会诊记录发起会话 `sessionId`；`live.json?session=` 按会话过滤，`meta.json` 可追溯。

**Q：某个医生超时/失败了怎么办？**
A：单医生失败只记为该条发言失败，不拖垮整轮；其他医生照常。可在配置里调 `timeoutSeconds`。

**Q：医生弃权了怎么办？**
A：`（不回应：理由）` 会被识别为弃权（`skipped`），不算失败，transcript 里标「弃权」，下一轮发言包仍保留这条记录。

**Q：和 `ask-sol.sh` 等脚本什么关系？**
A：底层同样是调外部 CLI，但会诊工具走裸 CLI、不带各脚本写死的项目 HEAD；医生注册表可随时把 command 指向任意脚本。

**Q：怎么加一个新专家？**
A：两种方式——配置里加一条 `doctors`；或每次 `open` 时用 `roster` 临时加。

## 无文件工具的医生（inlineFiles）

走 OpenAI 兼容路径的医生（`gemini-neon` / `gemini-helium`，`ask-*-oa.sh`）没有文件读取工具，只能看到附件路径。在注册表（或 roster）里给该医生加 `"inlineFiles": true`，插件会把 `files` 里列的文件内容直接内联进 prompt（单文件上限 120,000 字符、总计 300,000 字符，超出会注明截断/未附）。其余医生（codex / claude / agy）仍自己读文件，不受影响。
