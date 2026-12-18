# dsh-council — 多方会诊

把若干**外部评审机制**（`codex exec`、`claude -p` 等无头 CLI）召集进同一个 DSH 会话，形成一场可追溯的多方会诊：首轮各自独立发言，后续轮互相点名回应、反驳、修正，最后由宿主 agent 作为**主持人**判断分歧是否收敛并写综合判断。

## 工具

插件注册一个工具 `council`，四个动作：

| action | 作用 |
|---|---|
| `open` | 开会：建会诊目录，并发跑第 1 轮（各医生互不可见，防锚定）。返回 `id`。 |
| `round` | 续会：并发跑下一轮，把全部历史发言喂给每个医生，要求点名回应/反驳/修正。`focus` 可指定本轮焦点。 |
| `relay` | 逐方传话：把某一位医生的发言转发给其他医生，让他们专门针对这一条回应；每次一方，可连续调用。 |
| `close` | 闭会：写 `transcript.md` 与 `summary.md`，返回全部发言供主持人综合。 |
| `show` | 查看：不跑医生，返回状态与全部发言。 |

主持人（宿主 agent）负责决定跑几轮、中途换什么焦点、最终共识/分歧/建议。插件本身不做收敛判断。

默认节奏是**发言包循环**：`open` 收第 1 轮 → `round` 把第 1 轮所有专家的发言整理成一个「第 1 轮发言包」整包发给所有人 → 收第 2 轮 → 再打包分发 → 如此循环到收敛。`relay` 是可选的多余模式，用于只重点转述某一位的发言。

## 产物

默认目录 `~/.dsh/council/<id>/`：

- `meta.json`：议题、参与者、状态、轮数
- `rounds/N.json`：第 N 轮结构化发言（含耗时、错误）
- `transcript.md`：人类可读全文
- `summary.md`：闭会索引

## 配置

默认参与者（与 `ask-sol.sh` / `ask-astra.sh` / `ask-fable.sh` 同源，但走裸 CLI，不带各脚本写死的项目 HEAD）：

- `sol`：`codex exec`，`gpt-6.2-sol`，xhigh
- `astra`：`codex exec`，`gpt-6.3-astra`，xhigh
- `fable`：`claude -p`，`claude-fable-5-2`，xhigh

在 profile 的 patch 层覆盖：

```yaml
- insert:
    - id: dsh-council
      name: dsh-council
      config:
        councilDir: ~/.dsh/council
        maxRounds: 6
        doctors:
          - name: kiro
            role: 外部评审 · Kiro
            command: kiro-run
            args: ["{prompt}"]
            timeoutSeconds: 600
```

## 实时进度（会话内卡片）

每次 `council` 调用在会话流里渲染成一张卡片，位置就是这次调用发生的地方：发起时刻、状态徽标（`进行中 1/2 · 2m13s` / `完成 · 45.5s` / `已闭会` / `已提交 · 后台进行`（async）/ `失败`）、每位专家的状态与耗时，运行中还有进度条；点开按轮读发言与思考流（每位专家一完成发言即可见，不等整轮结束；有思考流的医生同时显示思考流；多轮用轮次标签切换），底部链接打开完整会诊页。数据来自 `/dsh-council/live.json?session=<id>` 与 `/dsh-council/council.json?id=<id>`，宿主快照不可用时退化为解析工具结果里的文字 transcript。

不依赖会话的独立页面仍在：`https://dsh.mobobo.cn/dsh-council/live`（2 秒自刷，支持 `?session=<id>` 过滤），每轮进度也会写进 `<id>/progress.json`。

## 常驻规则

每次发给专家的材料（open / round / relay）都以「议题 + 会诊规则」开头。规则固定为：只代表自己发言，针对他人回复只给己方意见/看法/分析，不替别人总结或转述，引用只到"同意/反对哪一点"为止，不改文件，无依据处标注需要验证，**不必每轮都回应**（输出「（不回应：理由）」即记为弃权，不算错误），**尽可能找出其他专家的问题点**（证据是否成立、推理是否跳步、有没有遗漏的边界或反例）。规则与议题逐轮重复，不靠模型记忆。

## 按会诊临时组阁

`open` 支持 `roster` 参数，直接传本场的专家名单与各自 CLI/模型配置；后续 `round` 自动沿用这批人（定义已冻结进 `meta.json`，不依赖全局配置）。

```js
council(action="open", topic="……", roster=[
  { name: "sol",   command: "codex",  args: ["exec","-c","model=\"gpt-6.2-sol\"","{prompt}"], role: "外部评审 A" },
  { name: "haiku", command: "claude", args: ["-p","--model","claude-haiku-4-5","{prompt}"], role: "外部评审 B" }
])
```

## 注意

- 每轮是**一个阻塞的工具调用**：3 位医生并发，最慢者决定本轮时长（xhigh 通常 3–10 分钟）。
- `args` 里的 `{prompt}` 会被替换成完整发言材料；不写 `{prompt}` 则从 stdin 传入。`{lastMessage}` 会替换成临时文件路径（codex 的 `-o` 用）。
- 医生只应读材料，不应改文件；prompt 里已明确要求。`claude` 默认带 `--dangerously-skip-permissions` 才能读文件，如不需要可在配置里去掉。
- 外部 CLI 需要已登录、在 PATH 中；单医生失败只记录错误，不拖垮整轮。
