# Codex JSONL schema notes

本文件记录 parser 支持的事件形态和关联策略。它只描述字段结构，不包含真实 session、用户正文、项目路径或个人会话标识。

## 支持的正文入口

真实用户正文优先从以下事件中提取：

- `event_msg` → `payload.type=item_completed` → `payload.item.type=UserMessage` → `item.content[].text`；
- `event_msg` → `payload.type=user_message` → `payload.message`；
- 在缺少专用用户事件的旧 schema 中，才保守使用 `response_item` → `role=user`，并过滤 harness 注入内容。

Codex final answer 优先从以下事件中提取：

1. `response_item` → `payload.type=message` → `role=assistant` → `phase=final_answer`；
2. `event_msg` → `payload.type=item_completed` → `payload.item.type=AgentMessage` → `phase=final_answer`；
3. `event_msg` → `payload.type=task_complete` → `last_agent_message`。

同一个 final 可能同时出现在多个事件中。parser 会按上述优先级选出一个 canonical representation；文本不一致时保留最高优先级结果并记录 warning，`--strict` 会让 CLI 失败。

## Turn 关联

- 优先使用事件或 payload 中的 `turn_id`；
- response item 的 metadata 中存在 turn ID 时，用于回连缺少直接 turn ID 的用户消息；
- 没有 turn ID 时，只有一个未完成 turn 才使用 active-turn fallback；
- 某些 session 没有 `ordinal`，这种情况下保留 parser 发现 turn 的原始顺序，不按 turn ID 排序；
- 被中止的 turn 会保留为 `unfinished`，不会伪造 final answer。

## 明确排除的内容

以下内容不进入 clean transcript：

- reasoning 和 encrypted content；
- commentary / progress message；
- tool call、tool output、命令执行和文件变更日志；
- environment、permissions、skills、AGENTS 和 `codex_internal_context` 等 harness 注入上下文；
- token、world、turn context；
- compaction 事件和未知事件。

## 诊断方式

当新的 Codex session schema 无法正常提取时，先运行：

```text
python tools/inspect_session.py SESSION.jsonl
```

inspection 工具只输出事件结构、类型计数和字段信息，不输出用户正文或 final answer 内容。修复 parser 时，应同时为 Python 和 TypeScript 实现补充最小化测试，并使用脱敏 fixture 做交叉验证。
