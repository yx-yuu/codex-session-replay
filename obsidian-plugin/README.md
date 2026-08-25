# Codex Session Replay for Obsidian

这是一个完全本地运行的 Obsidian 插件。它不会调用 Python、网络或 LLM，会把 Vault 内的 Codex 或 Claude Code 原始 JSONL 机械过滤为 Markdown replay。

插件默认生成面向阅读的 Markdown：不写隐藏 source comments，并自动把消息正文中的 ATX / Setext 标题下移，避免正文标题破坏 replay 的 turn 层级。普通代码围栏、blockquote/list 中嵌套的代码围栏和缩进代码中的标题不会被修改。原始 JSONL 和 JSON canonical model 仍然保留精确正文。

## 使用

1. 把 Codex 或 Claude Code 原始 <code>.jsonl</code> 文件复制到当前 Vault 内。
2. 打开命令面板，执行 <code>Codex Session Replay: Export JSONL session</code>。
3. 选择一个 <code>.jsonl</code> 文件。
4. 插件把结果保存到设置中的输出目录，默认是原始 <code>.jsonl</code> 所在的同一个文件夹，并默认打开生成的 Markdown。

如果当前打开的文件本身是 <code>.jsonl</code>，也可以执行：

~~~text
Codex Session Replay: Export active JSONL session
~~~

插件默认不覆盖已有 replay；如果目标文件已经存在，会自动追加数字后缀。原始 JSONL 永远不会被修改。

例如：

~~~text
Raw/Codex/session.jsonl
Raw/Codex/session.replay.md
~~~

如果希望统一放到固定目录，可以在插件设置中填写 <code>Sessions</code> 或其他 Vault-relative 路径。

## 输出设置

插件设置中的 <code>Source comments</code> 默认关闭。开启后，生成的 Markdown 会在 User、Codex/Claude 和 turn 附近加入隐藏的 source line、ordinal、turn ID 和 final source kind，适合 trace、审计和 schema 排查。

正文标题默认会下移三级。例如消息里的：

~~~markdown
# 项目标题
## 子标题
~~~

会在 replay 中显示为：

~~~markdown
#### 项目标题
##### 子标题
~~~

围栏代码块和四空格/Tab 缩进代码中的 <code>#</code> 不会被修改。

Markdown 只有 H1–H6 六级标题，因此原始 H4–H6 在下移后会限制在 H6。

新安装的插件默认关闭 source comments。升级已有安装时，插件会保留已经保存的设置；如果旧版本曾保存过 <code>includeSourceComments: true</code>，需要在插件设置中手动关闭 <code>Source comments</code>。

## 开发安装

在本目录运行：

~~~text
npm install
npm run build
~~~

然后把以下三个文件复制到 Vault 的 <code>.obsidian/plugins/codex-session-replay/</code>：

~~~text
main.js
manifest.json
versions.json
~~~

在 Obsidian 的 Community plugins 设置中启用插件。

开发时可以运行：

~~~text
npm run dev
~~~

## 设计边界

- 真实用户正文优先来自 <code>event_msg/item_completed/UserMessage</code>；对于另一种真实 Codex schema，也支持 <code>event_msg/payload.type=user_message</code> + <code>payload.message</code>。这类事件没有 turn ID 时，插件会优先用相邻 <code>response_item/role=user</code> 的 metadata 回连，避免长 session 中任务重叠导致错配。
- final answer 优先来自 <code>response_item/message/assistant/final_answer</code>，再使用 AgentMessage 和 task_complete fallback。
- Claude Code 支持 <code>type: user</code> / <code>type: assistant</code> 事件；包含真实文本的 user 记录开启 turn，<code>end_turn</code> / <code>stop_sequence</code> 的最后 assistant 文本作为 final answer。
- Claude Code 的 thinking、tool_use、tool_result、IDE 上下文、命令元消息和任务通知全部排除；主会话与 <code>subagents</code> 文件需要分别导出。
- 某些 session 没有 <code>ordinal</code>；这种情况下插件保留 turn 的原始发现顺序，不按 turn ID 排序，trace comment 也不会虚构 <code>ordinal: null</code>。
- reasoning、commentary、工具调用、命令执行、文件变更、注入上下文（包括 <code>codex_internal_context</code>）和 compaction 全部排除。
- canonical session 中的 User、Codex 和 Claude 正文不做总结、改写、截断或空白归一化；为了避免 Markdown 结构冲突，展示用 replay 只调整消息正文中的 ATX / Setext 标题层级。
- 插件使用 Obsidian Vault API 读取文件。为了跨 Desktop 和 Mobile 兼容，输入文件必须位于当前 Vault 内；插件会逐行处理 JSONL，但 Obsidian 的跨平台 Vault API 本身提供的是文件内容读取接口。
