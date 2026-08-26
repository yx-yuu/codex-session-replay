# Codex Session Replay

> 把 Codex 的原始 session JSONL，转换成可读、可检索、可交接的 clean transcript。

Codex Session Replay 是一个本地运行的、确定性的 Codex / Claude Code 会话整理工具。它从两种工具的原始 JSONL 中提取真实用户消息和最终回答，生成适合人工复盘、长期归档、团队交接、Obsidian 管理和脚本处理的干净视图。

它不调用 LLM，不总结，不做语义改写，也不把“看起来像对话”的运行时噪声混进结果。原始 JSONL 和 canonical JSON 永远保留精确正文；Markdown 是面向阅读的 derived view，会对消息中的标题层级做必要的结构化调整。

**本地运行 · 零 LLM · 零网络依赖 · 确定性输出 · Markdown / JSON · Obsidian**

## 它解决什么问题

Codex 或 Claude Code session 的原始 JSONL 适合机器记录，却不适合人直接阅读。一次任务可能同时包含：

- 用户真正提出的问题；
- Codex 的最终回答；
- reasoning、commentary、工具调用和命令执行日志；
- harness 注入的环境、权限、skills、AGENTS 和其他上下文；
- compaction、token、world、turn 等运行时信息；
- 同一个 final answer 的多个底层表示。

如果只是想回顾“我问了什么、Codex 最后给了什么答案”，直接阅读原始日志会非常嘈杂；把整份日志交给下一次 session，又会带来不必要的上下文和误读风险。

Codex Session Replay 把这件事变成一个可验证的转换：

~~~text
Codex / Claude Code 原始 session.jsonl
  ├─ reasoning / commentary / tool calls / execution logs
  ├─ injected context / compaction / runtime metadata
  └─ user messages + Codex final answers
                         │
                         ▼
Codex Session Replay
  ├─ Markdown：阅读、归档、交接、Obsidian
  └─ JSON：脚本处理、索引和二次集成
~~~

## 为什么值得使用

| 能力 | 对使用者的价值 |
| --- | --- |
| 原文保留 | 用户消息和最终回答的精确正文保存在 canonical JSON 和原始 JSONL 中，不被摘要、改写或“润色”改变 |
| 确定性处理 | 同一输入在同一版本下得到稳定结果，便于复现、审阅和测试 |
| 噪声隔离 | reasoning、commentary、工具调用、执行日志和注入上下文不会混入 clean transcript |
| 可回溯 | Markdown 可通过显式 trace 选项携带 source line、ordinal、turn_id 和 final source 指针 |
| 结构化输出 | 同一份 canonical session 可输出为 Markdown 或 JSON |
| 长 session 友好 | 支持 streaming JSONL 解析、未完成 turn 保留和按完整 turn 拆分 |
| 本地优先 | CLI 只依赖 Python 标准库；Obsidian 插件在 Vault 内独立运行，不调用 Python、网络或 LLM |
| 不破坏原始数据 | CLI 禁止输出覆盖输入 JSONL；插件遇到同名 replay 时自动使用数字后缀 |

## 你会得到什么

### Markdown replay

默认输出为 <code>SESSION.replay.md</code>，适合直接阅读、搜索、归档或交给新的 Codex / Claude Code session 作为历史上下文。输出标题和 front matter 会标明来源是 Codex 还是 Claude Code。

每个 turn 会按以下结构呈现：

~~~markdown
## Turn 1

### User

原始用户消息

### Codex

原始最终回答
~~~

输出还包含 YAML front matter，例如 session ID、开始时间、工作目录、模型和格式版本。为了保持正文干净，Markdown 默认不写隐藏 HTML source comments；需要审计或排查时，可以使用 <code>--with-source-comments</code> 显式开启。

消息正文中的 ATX 和 Setext 标题会整体下移三级：正文里的 <code>#</code>、<code>##</code> 和 <code>###</code> 会分别变成 <code>####</code>、<code>#####</code> 和 <code>######</code>，Setext 的 H1/H2 也会转换到对应层级，从而把 <code>H1</code>、<code>H2</code>、<code>H3</code> 留给 replay 自己的标题、turn 和角色标签。普通代码围栏、blockquote/list 中嵌套的代码围栏，以及缩进代码中的 <code>#</code> 不会被修改。原始正文仍可从 canonical JSON 或原始 JSONL 中取得。

Markdown 只有 H1–H6 六级标题，因此原始 H4–H6 在下移后会限制在 H6；如果原文使用了很深的标题层级，这几级可能合并。

### JSON replay

使用 <code>--format json</code> 可导出稳定的机器可读结构，包含：

- session metadata；
- 按 turn 重建的用户消息和 final answer；
- 每条消息的 source line、ordinal、turn ID 和 source kind；
- 完成状态、统计信息、warning 和 strict error；
- <code>format_version</code>，便于后续脚本识别数据格式。

### Split bundle

对超长 session 使用 <code>--split-turns N</code>，生成一个不会截断 turn 的 Markdown bundle：

~~~text
session.replay/
├─ index.md
├─ part-001.md
├─ part-002.md
└─ metadata.json
~~~

每个 part 最多包含 <code>N</code> 个 turn（包括未完成 turn）；<code>index.md</code> 负责导航，<code>metadata.json</code> 保存 bundle 元数据。拆分只发生在 turn 边界，不会把一条用户消息或一条 final answer 从中间切开。

## 快速开始

### 环境要求

- Python 3.10+
- CLI 无第三方 Python 依赖

### 安装 CLI

在仓库根目录执行：

~~~bash
python -m pip install .
~~~

如果只想在源码目录试用，也可以不安装，直接使用模块入口：

~~~bash
python -m session_replay replay path/to/SESSION.jsonl
~~~

安装后，CLI 入口为 <code>codex-session-replay</code>；<code>session-replay</code> 是同一入口的兼容别名。

### 导出第一份 replay

~~~bash
codex-session-replay replay path/to/SESSION.jsonl
~~~

默认生成：

~~~text
path/to/SESSION.replay.md
~~~

最常见的自定义方式：

~~~bash
# 指定输出文件
codex-session-replay replay SESSION.jsonl -o previous-session.md

# 输出到标准输出，方便管道或临时查看
codex-session-replay replay SESSION.jsonl --stdout

# 导出机器可读 JSON
codex-session-replay replay SESSION.jsonl --format json -o SESSION.replay.json

# Claude Code：自动识别来源
codex-session-replay replay "\\\\wsl.localhost\\Ubuntu\\home\\yyx\\.claude\\projects\\-home-yyx-code-SemGuard\\SESSION.jsonl"

# Claude Code：显式指定来源格式
codex-session-replay replay "\\\\wsl.localhost\\Ubuntu\\home\\yyx\\.claude\\projects\\-home-yyx-code-SemGuard\\SESSION.jsonl" --source-format claude
~~~

命令完成后会报告源文件大小、输出大小、压缩比例、turn 数、用户消息数、final 数、未完成 turn 数和被忽略的事件数。

## CLI 选项

所有功能都通过一个简单的 <code>replay</code> 子命令提供：

~~~text
codex-session-replay replay SESSION.jsonl [options]
~~~

| 选项 | 作用 |
| --- | --- |
| <code>-o, --output PATH</code> | 指定输出文件；和 <code>--split-turns</code> 一起使用时指定输出目录 |
| <code>--stdout</code> | 将 replay 写到标准输出；诊断信息写到标准错误 |
| <code>--format markdown|json</code> | 选择 Markdown 或 JSON，默认是 Markdown |
| <code>--split-turns N</code> | 按完整 turn 拆分 Markdown bundle，每个 part 最多 <code>N</code> 个 turn |
| <code>--strict</code> | 当同一 turn 的多个 final representation 文本不一致时失败 |
| <code>--source-format auto|codex|claude</code> | 指定输入来源格式，默认自动识别 |
| <code>--with-source-comments</code> | Markdown 写入隐藏的 source pointer comments，适合 trace、审计和 schema 排查 |

默认不写 source comments。旧的 <code>--no-source-comments</code> 仍作为兼容选项接受，但不会改变默认行为。

### 长 session 拆分

~~~bash
codex-session-replay replay SESSION.jsonl --split-turns 20 -o session-replay/
~~~

如果不指定 <code>-o</code>，默认生成 <code>SESSION.replay/</code>。输出目录包含 <code>index.md</code>、<code>part-*.md</code> 和 <code>metadata.json</code>。

### 严格校验 final answer

同一个 final answer 在真实 session 中可能同时出现在多个事件里。默认情况下，工具按以下优先级选出 canonical representation，并在文本冲突时给出 warning：

1. <code>response_item</code>
2. <code>event_msg</code> 中的 <code>AgentMessage</code>
3. <code>task_complete.last_agent_message</code>

如果这是审计、批处理或 CI 场景，可以启用：

~~~bash
codex-session-replay replay SESSION.jsonl --strict
~~~

一旦发现重复 final 的文本不一致，命令会以失败状态结束，而不是静默接受冲突。

### Claude Code session

Claude Code 的项目会话通常位于 WSL 的 <code>~/.claude/projects/</code> 下，Windows 可以通过类似下面的 UNC 路径访问：

~~~text
\\\\wsl.localhost\\Ubuntu\\home\\yyx\\.claude\\projects\\
~~~

每个项目目录中的主会话 <code>.jsonl</code> 文件可以直接作为 <code>replay</code> 输入。插件和 CLI 默认会根据首个事件自动识别 Codex 或 Claude Code；如果文件开头包含不常见的事件，也可以使用 <code>--source-format claude</code> 显式指定。

Claude Code parser 会把包含真实文本的 <code>type: user</code> 记录作为用户消息，把带有 <code>end_turn</code> 或 <code>stop_sequence</code> 的最后 assistant 文本作为 final answer，并排除 thinking、tool_use、tool_result、IDE 上下文、命令元消息和任务通知。<code>subagents</code> 目录中的 JSONL 也可以单独传入进行 replay，不会被自动混入主会话。

## Windows 桌面入口

如果不想记命令，直接双击仓库根目录的 <code>start_gui.bat</code> 即可打开本地桌面转换界面。它不是 Web UI，不需要浏览器，也不会上传会话内容。

界面流程很短：

1. 选择 Codex 或 Claude Code 的 <code>.jsonl</code>；
2. 保持来源格式为 <code>auto</code>，或手动指定 <code>codex</code> / <code>claude</code>；
3. 选择 Markdown 或 JSON，必要时打开 Markdown 来源行号注释；
4. 点击“开始转换”，界面会预览结果并把文件写到输出路径。

默认输出到本项目根目录：<code>SESSION.replay.md</code> 或 <code>SESSION.replay.json</code>，不会写回原始 JSONL 所在的 Codex / Claude Code 目录。Windows 文件选择器可以直接访问 WSL 路径，例如 <code>\\\\wsl.localhost\\Ubuntu\\home\\yyx\\.claude\\projects\\...</code>。

该入口使用 Python 自带的 Tkinter，要求 Python 3.10+；<code>start_gui.bat</code> 会优先使用 <code>pyw</code> / <code>pythonw</code>，因此正常启动时不会额外保留命令行窗口。

## 提取规则与可靠性

工具只提取两类正文：

- 原始 <code>UserMessage</code> 的用户正文；
- 每个 Codex turn 或 Claude Code 用户回合的一个最终回答。

以下内容会被过滤：

- reasoning 和 encrypted content；
- commentary / progress message；
- tool call、tool output、命令执行和文件变更日志；
- harness 注入的 environment、permissions、skills、AGENTS 和 <code>codex_internal_context</code>；
- token、world、turn context；
- compaction 事件和其他未知事件。

Claude Code 记录还会过滤 thinking、<code>tool_use</code>、<code>tool_result</code>、<code>&lt;ide_opened_file&gt;</code>、<code>&lt;ide_selection&gt;</code>、<code>&lt;task-notification&gt;</code>、命令元消息和 sidecar 运行时事件。主会话和 <code>subagents</code> 会话需要分别传入，避免把不同 agent 的对话混在一个 replay 中。

实现针对真实 Codex 和 Claude Code session 中出现的 schema 变体进行关联，包括：

- <code>event_msg/item_completed/UserMessage</code>；
- <code>event_msg/user_message</code>；
- 缺少 <code>ordinal</code> 的 session；
- 用户消息没有直接 <code>turn_id</code>、需要通过相邻 response metadata 回连的 session；
- 被中止或没有 final answer 的未完成 turn。
- Claude Code 的 <code>type: user</code> / <code>type: assistant</code> 事件；
- Claude Code 工具回合与 <code>end_turn</code> / <code>stop_sequence</code> final answer 的关联；
- Claude Code 没有显式 stop reason 时的最后 assistant 文本 fallback。

解析具有以下行为：

- canonical model 和 JSON 中的 User / Codex / Claude 正文不做总结、改写、截断或空白归一化；Markdown 只会在代码块之外调整 ATX / Setext 标题层级；
- 同一 turn 的重复 final 只输出一次；
- 未完成 turn 不会被丢弃，会保留用户消息并标记为 <code>unfinished</code>；
- malformed JSON 会报告具体行号；
- 原始 JSONL 采用逐行 streaming reader，不把整份原始事件树读入内存；
- 输出不会覆盖输入 JSONL。

## Obsidian 插件

仓库提供了一个不依赖 Python 的 Obsidian 插件入口，位于 [obsidian-plugin/](obsidian-plugin/)。

它适合希望把 Codex 或 Claude Code session 直接沉淀到 Vault 的用户：

1. 将 Codex 或 Claude Code 原始 <code>.jsonl</code> 放进当前 Vault；
2. 打开命令面板，执行 <code>Codex Session Replay: Export JSONL session</code>；
3. 选择 session 文件；
4. 插件在默认目录生成同名的 <code>.replay.md</code> 并打开结果。

也可以在当前打开的 <code>.jsonl</code> 文件上执行：

~~~text
Codex Session Replay: Export active JSONL session
~~~

插件支持：

- 在 Vault 内选择任意 <code>.jsonl</code> session；
- 自动识别 Codex / Claude Code JSONL；
- 默认写回原始 JSONL 所在文件夹；
- 在设置中指定 Vault-relative 输出目录；
- 不覆盖已有 replay，自动追加 <code>-1</code>、<code>-2</code> 等数字后缀；
- 不调用 Python、网络、外部进程或 LLM；
- Desktop 和 Mobile 均可用，输入文件需要位于当前 Vault 内。

新安装的插件默认关闭 source comments。升级已有安装时，插件会保留已经保存的设置；如果旧版本曾保存过 <code>includeSourceComments: true</code>，需要在插件设置中手动关闭 <code>Source comments</code>。

当前插件采用本地构建和手动安装：

~~~bash
cd obsidian-plugin
npm install
npm run build
~~~

然后将以下文件复制到当前 Vault 的 <code>.obsidian/plugins/codex-session-replay/</code>：

~~~text
main.js
manifest.json
versions.json
~~~

最后在 Obsidian 的 Community plugins 设置中启用 <code>Codex Session Replay</code>。更完整的插件说明见 [obsidian-plugin/README.md](obsidian-plugin/README.md)。

## 设计边界

### 它刻意不做什么

Codex Session Replay 不是：

- LLM 总结器；
- 对话改写器或分类器；
- thinking / reasoning / 工具执行记录查看器；
- 当前 repository 状态的快照；
- 原始 JSONL 的替代品。

它的目标是提供一个干净、可信、可复现的历史上下文视图。输出顶部会明确提示：这是过去 session 的历史记录，不代表当前 repository state；新的 Codex 或 Claude Code session 读取后仍应检查当前仓库。

如果你需要保留“为什么这样做”“运行了什么命令”“工具返回了什么”这类执行证据，请同时保存原始 JSONL。Replay 只保留对人工复盘和上下文交接最重要的 User / final-answer 主线，这是它的产品边界，也是它能保持轻量和可读的原因。

### 分享前请检查元数据

为了支持基本识别，Markdown 始终包含：

- 本地 source file 路径；
- session ID、工作目录、时间和模型等 front matter。

只有使用 <code>--with-source-comments</code> 时，Markdown 才会额外包含 source line、ordinal、turn ID 和 final source kind。无论是否开启 trace，公开分享 replay 前都应检查本地路径、项目名和 session 标识。

## 未来 schema 变化时如何排查

当 Codex 的 JSONL 结构发生变化，先运行 schema inspection 工具：

~~~bash
python tools/inspect_session.py SESSION.jsonl
~~~

它只输出事件结构、类型计数和字段信息，不输出用户正文或 final answer 内容，适合在不泄露会话内容的情况下确认 Codex 或 Claude Code 的新 schema。对 Claude Code 还会统计 `message.role`、`message.type` 和 `message.content.type`。

当前已验证的识别依据和 schema 说明见 [docs/schema-notes.md](docs/schema-notes.md)。

## 开发与验证

项目的 Python 部分只依赖标准库：

~~~bash
python -m unittest discover -s tests -v
~~~

Obsidian 插件测试和构建：

~~~bash
cd obsidian-plugin
npm install
npm test
npm run build
~~~

代码结构：

~~~text
session_replay/
├─ cli.py       # CLI 参数、输出路径和诊断信息
├─ parser.py    # streaming JSONL parser 与 turn 关联
├─ claude_parser.py # Claude Code JSONL parser 与 turn 关联
├─ model.py     # canonical session model
└─ renderer.py  # Markdown / JSON renderer

obsidian-plugin/
├─ src/parser.ts
├─ src/renderer.ts
└─ src/main.ts

tools/inspect_session.py
tests/
docs/schema-notes.md
~~~

测试覆盖重复 final、harness 注入、未知事件、compaction、未完成 turn、多条用户消息、malformed JSON、source conflict、canonical 正文保留、普通/嵌套代码围栏、ATX / Setext 标题隔离、trace comments、split-turn 边界，以及 Claude Code 的 IDE 上下文、thinking、工具回合和未完成回合过滤；插件在显式提供本地 fixture 时还会针对真实 session 进行交叉验证。

真实 session 回归不会随仓库提交任何原始会话或个人样本。需要在本地验证时，可通过环境变量显式提供脱敏 fixture：

~~~powershell
$env:CODEX_SESSION_REPLAY_FIXTURE = "C:\\path\\to\\redacted-session.jsonl"
$env:CODEX_SESSION_REPLAY_CANONICAL = "C:\\path\\to\\redacted-session.replay.json"
npm test
~~~

## 当前状态

- CLI 版本：<code>0.1.0</code>
- Obsidian 插件版本：<code>0.1.0</code>
- Python：<code>3.10+</code>
- Python 运行时依赖：标准库
- 输出格式版本：<code>1</code>
- 输入来源：Codex、Claude Code
- 分发方式：源码安装；Obsidian 插件本地构建后手动安装

如果你在使用中遇到新的 Codex / Claude Code session schema、需要更多输出格式，或希望把 replay 接入自己的归档流程，欢迎基于真实样本和可复现步骤反馈问题。
