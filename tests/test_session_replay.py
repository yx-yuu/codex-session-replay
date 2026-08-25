from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from session_replay.cli import main
from session_replay.parser import EmptySessionError, MalformedJSONError, parse_session
from session_replay.renderer import render_json, render_markdown


class EventBuilder:
    def __init__(self) -> None:
        self.ordinal = 0
        self.events: list[dict] = []

    def add(self, event_type: str, payload: dict | None = None, **extra: object) -> dict:
        event = {
            "timestamp": f"2026-08-13T00:00:{self.ordinal:02d}Z",
            "ordinal": self.ordinal,
            "type": event_type,
        }
        if payload is not None:
            event["payload"] = payload
        event.update(extra)
        self.events.append(event)
        self.ordinal += 1
        return event

    def meta(self) -> None:
        self.add(
            "session_meta",
            {
                "session_id": "session-test",
                "timestamp": "2026-08-13T00:00:00Z",
                "cwd": "/tmp/project",
                "model_provider": "test-provider",
                "cli_version": "test",
            },
        )

    def task_started(self, turn_id: str) -> None:
        self.add("event_msg", {"type": "task_started", "turn_id": turn_id})

    def user(self, turn_id: str, text: str, message_id: str | None = None) -> dict:
        item = {
            "type": "UserMessage",
            "id": message_id or f"user-{self.ordinal}",
            "content": [{"type": "text", "text": text, "text_elements": []}],
        }
        return self.add(
            "event_msg",
            {"type": "item_completed", "turn_id": turn_id, "item": item},
        )

    def agent(
        self,
        turn_id: str,
        text: str,
        message_id: str | None = None,
        phase: str = "final_answer",
    ) -> dict:
        item = {
            "type": "AgentMessage",
            "id": message_id or f"agent-{self.ordinal}",
            "phase": phase,
            "content": [{"type": "Text", "text": text}],
        }
        return self.add(
            "event_msg",
            {"type": "item_completed", "turn_id": turn_id, "item": item},
        )

    def response(
        self,
        role: str,
        text: str,
        *,
        phase: str | None = None,
        message_id: str | None = None,
        content_type: str = "output_text",
    ) -> dict:
        payload = {
            "type": "message",
            "role": role,
            "content": [{"type": content_type, "text": text}],
        }
        if phase is not None:
            payload["phase"] = phase
        if message_id is not None:
            payload["id"] = message_id
        return self.add("response_item", payload)

    def task_complete(self, turn_id: str, text: str) -> dict:
        return self.add(
            "event_msg",
            {
                "type": "task_complete",
                "turn_id": turn_id,
                "started_at": 0,
                "completed_at": 1,
                "last_agent_message": text,
            },
        )


def write_events(path: Path, events: list[dict], *, malformed_line: str | None = None) -> None:
    with path.open("w", encoding="utf-8", newline="") as handle:
        for event in events:
            handle.write(json.dumps(event, ensure_ascii=False) + "\n")
        if malformed_line is not None:
            handle.write(malformed_line + "\n")


def complete_turn(
    builder: EventBuilder,
    turn_id: str,
    user_text: str,
    final_text: str,
    *,
    include_agent: bool = True,
    include_response: bool = True,
    include_task_complete: bool = True,
) -> None:
    builder.task_started(turn_id)
    builder.user(turn_id, user_text, message_id=f"user-{turn_id}")
    agent_id = f"agent-{turn_id}"
    if include_agent:
        builder.agent(turn_id, final_text, message_id=agent_id)
    if include_response:
        builder.response(
            "assistant",
            final_text,
            phase="final_answer",
            message_id=agent_id,
        )
    if include_task_complete:
        builder.task_complete(turn_id, final_text)


class SessionReplayTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.root = Path(self.temp_dir.name)

    def parse_builder(self, builder: EventBuilder, name: str = "session.jsonl"):
        path = self.root / name
        write_events(path, builder.events)
        return path, parse_session(path)

    def test_simple_complete_turn(self) -> None:
        builder = EventBuilder()
        builder.meta()
        complete_turn(builder, "turn-1", "理解当前项目", "已理解当前项目。")

        _, session = self.parse_builder(builder)

        self.assertEqual(session.metadata.session_id, "session-test")
        self.assertEqual(len(session.turns), 1)
        turn = session.turns[0]
        self.assertEqual(turn.user_messages[0].text, "理解当前项目")
        self.assertEqual(turn.final_answer.text, "已理解当前项目。")
        self.assertEqual(turn.status, "complete")
        self.assertEqual(session.statistics.source_line_count, len(builder.events))
        self.assertEqual(session.statistics.user_message_count, 1)
        self.assertEqual(session.statistics.final_answer_count, 1)

    def test_execution_noise_and_injected_user_are_excluded(self) -> None:
        builder = EventBuilder()
        builder.meta()
        builder.task_started("turn-1")
        builder.response("user", "<environment_context>do not keep</environment_context>")
        builder.response("developer", "<skills_instructions>do not keep</skills_instructions>")
        builder.user("turn-1", "真实用户消息", message_id="user-1")
        builder.agent("turn-1", "progress commentary", message_id="commentary-1", phase="commentary")
        builder.add(
            "response_item",
            {
                "type": "message",
                "role": "assistant",
                "phase": "commentary",
                "content": [{"type": "output_text", "text": "response commentary"}],
            },
        )
        builder.add("response_item", {"type": "reasoning", "encrypted_content": "secret"})
        builder.add(
            "event_msg",
            {
                "type": "item_completed",
                "turn_id": "turn-1",
                "item": {"type": "Reasoning", "id": "reason-1", "summary": ["reasoning"]},
            },
        )
        builder.add(
            "event_msg",
            {
                "type": "item_completed",
                "turn_id": "turn-1",
                "item": {"type": "CommandExecution", "id": "command-1", "command": "rm -rf"},
            },
        )
        builder.add(
            "event_msg",
            {
                "type": "item_completed",
                "turn_id": "turn-1",
                "item": {"type": "FileChange", "id": "file-1", "path": "secret.txt"},
            },
        )
        complete_turn(
            builder,
            "turn-2",
            "second user",
            "second answer",
        )
        # The first turn has its final representation after the noise, to make
        # sure the state machine does not treat commentary as a final answer.
        builder.agent("turn-1", "真实最终回答", message_id="agent-1")
        builder.response(
            "assistant",
            "真实最终回答",
            phase="final_answer",
            message_id="agent-1",
        )
        builder.task_complete("turn-1", "真实最终回答")

        _, session = self.parse_builder(builder)
        self.assertEqual([message.text for message in session.turns[0].user_messages], ["真实用户消息"])
        self.assertEqual(session.turns[0].final_answer.text, "真实最终回答")
        rendered = render_markdown(session)
        for forbidden in (
            "environment_context",
            "skills_instructions",
            "progress commentary",
            "response commentary",
            "rm -rf",
            "secret.txt",
        ):
            self.assertNotIn(forbidden, rendered)

    def test_user_message_event_variant_and_aborted_turn_are_supported(self) -> None:
        builder = EventBuilder()
        builder.meta()
        builder.task_started("turn-aborted")
        builder.add(
            "event_msg",
            {"type": "user_message", "message": "aborted user"},
        )
        builder.add(
            "event_msg",
            {"type": "turn_aborted", "turn_id": "turn-aborted"},
        )
        builder.task_started("turn-next")
        builder.response(
            "user",
            "<environment_context>ignore this injected context</environment_context>",
            message_id="injected",
        )
        builder.add(
            "event_msg",
            {"type": "user_message", "message": "next real user"},
        )
        builder.add(
            "event_msg",
            {
                "type": "agent_message",
                "phase": "final_answer",
                "message": "next final",
            },
        )
        builder.task_complete("turn-next", "next final")

        _, session = self.parse_builder(builder)
        self.assertEqual(len(session.turns), 2)
        self.assertEqual(session.statistics.user_message_count, 2)
        self.assertEqual(session.statistics.final_answer_count, 1)
        self.assertEqual(session.statistics.unfinished_turn_count, 1)
        self.assertEqual(session.turns[0].user_messages[0].text, "aborted user")
        self.assertEqual(session.turns[1].user_messages[0].text, "next real user")
        self.assertEqual(session.turns[1].final_answer.text, "next final")
        self.assertEqual(
            session.warnings,
            ["turn turn-aborted has UserMessage(s) but no final answer"],
        )

    def test_overlapping_turns_use_adjacent_response_items_for_association(self) -> None:
        builder = EventBuilder()
        builder.meta()
        builder.task_started("turn-a")
        builder.add(
            "response_item",
            {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "context\n真实用户 A"}],
                "internal_chat_message_metadata_passthrough": {"turn_id": "turn-a"},
            },
        )
        builder.add("event_msg", {"type": "user_message", "message": "真实用户 A"})
        builder.task_started("turn-b")
        builder.add(
            "response_item",
            {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "context\n真实用户 B"}],
                "internal_chat_message_metadata_passthrough": {"turn_id": "turn-b"},
            },
        )
        builder.add("event_msg", {"type": "user_message", "message": "真实用户 B"})
        builder.add("event_msg", {"type": "agent_message", "phase": "final_answer", "message": "回答 A"})
        builder.add(
            "response_item",
            {
                "type": "message",
                "role": "assistant",
                "phase": "final_answer",
                "content": [{"type": "output_text", "text": "回答 A"}],
                "internal_chat_message_metadata_passthrough": {"turn_id": "turn-a"},
            },
        )
        builder.task_complete("turn-a", "回答 A")
        builder.add("event_msg", {"type": "agent_message", "phase": "final_answer", "message": "回答 B"})
        builder.add(
            "response_item",
            {
                "type": "message",
                "role": "assistant",
                "phase": "final_answer",
                "content": [{"type": "output_text", "text": "回答 B"}],
                "internal_chat_message_metadata_passthrough": {"turn_id": "turn-b"},
            },
        )
        builder.task_complete("turn-b", "回答 B")

        _, session = self.parse_builder(builder)
        self.assertEqual([turn.turn_id for turn in session.turns], ["turn-a", "turn-b"])
        self.assertEqual([message.text for turn in session.turns for message in turn.user_messages], ["真实用户 A", "真实用户 B"])
        self.assertEqual([turn.final_answer.text for turn in session.turns], ["回答 A", "回答 B"])
        self.assertEqual(session.statistics.clean_turn_count, 2)
        self.assertEqual(session.statistics.user_message_count, 2)
        self.assertEqual(session.statistics.final_answer_count, 2)
        self.assertEqual(session.warnings, [])

    def test_duplicate_final_representation_is_emitted_once(self) -> None:
        builder = EventBuilder()
        builder.meta()
        complete_turn(builder, "turn-1", "user", "final")
        # Exact duplicate raw records are ignored by event identity.
        builder.events.append(builder.events[-1].copy())
        builder.events.append(builder.events[-2].copy())

        _, session = self.parse_builder(builder)
        self.assertEqual(session.statistics.final_answer_count, 1)
        self.assertEqual(session.turns[0].final_answer.source_kind, "response_item")
        self.assertGreaterEqual(session.statistics.duplicate_event_count, 2)

    def test_unfinished_turn_is_preserved(self) -> None:
        builder = EventBuilder()
        builder.meta()
        builder.task_started("turn-open")
        builder.user("turn-open", "继续这个未完成的任务", message_id="user-open")
        builder.add("event_msg", {"type": "item_completed", "turn_id": "turn-open", "item": {"type": "CommandExecution", "id": "cmd"}})

        _, session = self.parse_builder(builder)
        self.assertEqual(len(session.turns), 1)
        self.assertIsNone(session.turns[0].final_answer)
        self.assertEqual(session.statistics.unfinished_turn_count, 1)
        self.assertIn("> Status: unfinished", render_markdown(session))

    def test_multiple_user_messages_keep_order_and_bodies(self) -> None:
        builder = EventBuilder()
        builder.meta()
        builder.task_started("turn-1")
        builder.user("turn-1", "第一条", message_id="user-1")
        builder.user("turn-1", "第二条\n\n包含空行", message_id="user-2")
        builder.agent("turn-1", "回答", message_id="agent-1")
        builder.response("assistant", "回答", phase="final_answer", message_id="agent-1")
        builder.task_complete("turn-1", "回答")

        _, session = self.parse_builder(builder)
        self.assertEqual([m.text for m in session.turns[0].user_messages], ["第一条", "第二条\n\n包含空行"])
        rendered = render_markdown(session)
        self.assertLess(rendered.index("第一条"), rendered.index("第二条"))
        self.assertEqual(rendered.count("### User"), 2)

    def test_compaction_and_unknown_events_are_ignored(self) -> None:
        builder = EventBuilder()
        builder.meta()
        builder.add(
            "compacted",
            {
                "message": "compaction summary must not leak",
                "replacement_history": [
                    {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "fake history"}]}
                ],
            },
        )
        builder.add("future_event", {"type": "future_payload", "text": "unknown"})
        complete_turn(builder, "turn-1", "real user", "real final")

        _, session = self.parse_builder(builder)
        rendered = render_markdown(session)
        self.assertNotIn("compaction summary", rendered)
        self.assertNotIn("fake history", rendered)
        self.assertNotIn("unknown", rendered)
        self.assertEqual(session.statistics.unknown_event_count, 1)

    def test_malformed_json_reports_line_number(self) -> None:
        builder = EventBuilder()
        builder.meta()
        path = self.root / "malformed.jsonl"
        write_events(path, builder.events, malformed_line='{"type":')

        with self.assertRaises(MalformedJSONError) as raised:
            parse_session(path)
        self.assertEqual(raised.exception.line_number, 2)
        self.assertIn("malformed JSON", str(raised.exception))
        self.assertIn("malformed.jsonl:2", str(raised.exception))

    def test_conflicting_final_sources_warn_and_strict_fails(self) -> None:
        builder = EventBuilder()
        builder.meta()
        builder.task_started("turn-1")
        builder.user("turn-1", "user", message_id="user-1")
        builder.agent("turn-1", "event answer", message_id="agent-1")
        builder.response("assistant", "response answer", phase="final_answer", message_id="agent-1")
        builder.task_complete("turn-1", "task answer")
        path, session = self.parse_builder(builder)

        self.assertEqual(session.turns[0].final_answer.text, "response answer")
        self.assertTrue(session.strict_errors)
        self.assertTrue(any("inconsistent final answer sources" in warning for warning in session.warnings))

        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(io.StringIO()) as errors:
            exit_code = main(["replay", str(path), "--stdout", "--strict"])
        self.assertEqual(exit_code, 2)
        self.assertEqual(output.getvalue(), "")
        self.assertIn("inconsistent final answer sources", errors.getvalue())

    def test_markdown_rebases_headings_and_trace_is_opt_in(self) -> None:
        fence = chr(96) * 3
        inline = chr(96)
        user_text = (
            f"# 用户标题\n\n- 列表\n\n{fence}python\n"
            "# 代码中的标题\nprint('你好')\n"
            f"{fence}\n\n> # 引用标题\n\n    # 缩进代码\n\n"
            "[链接](https://example.com)"
        )
        final_text = (
            f"## Codex 标题\n\n结论：{inline}原文{inline}\n\n"
            f"{fence}text\n# 代码中的标题\n保留换行\n{fence}"
        )
        builder = EventBuilder()
        builder.meta()
        complete_turn(builder, "turn-1", user_text, final_text)
        _, session = self.parse_builder(builder)

        rendered = render_markdown(session)
        self.assertNotIn("<!-- source_line:", rendered)
        self.assertNotIn("<!-- turn_id: turn-1 -->", rendered)
        self.assertIn("#### 用户标题", rendered)
        self.assertIn("##### Codex 标题", rendered)
        self.assertIn("> #### 引用标题", rendered)
        self.assertIn(f"{fence}python\n# 代码中的标题\nprint('你好')\n{fence}", rendered)
        self.assertIn(f"{fence}text\n# 代码中的标题\n保留换行\n{fence}", rendered)
        self.assertIn("    # 缩进代码", rendered)

        traced = render_markdown(session, include_source_comments=True)
        self.assertIn("<!-- source_line:", traced)
        self.assertIn("<!-- turn_id: turn-1 -->", traced)
        self.assertNotIn("No LLM summarization was used.", user_text)
        self.assertEqual(session.turns[0].user_messages[0].source_line, 3)
        self.assertEqual(session.turns[0].final_answer.source_line, 5)

        canonical = json.loads(render_json(session))
        self.assertEqual(canonical["turns"][0]["user_messages"][0]["text"], user_text)
        self.assertEqual(canonical["turns"][0]["final_answer"]["text"], final_text)

    def test_trace_comments_omit_missing_ordinals(self) -> None:
        builder = EventBuilder()
        builder.meta()
        complete_turn(builder, "turn-1", "user", "answer")
        for event in builder.events:
            event.pop("ordinal", None)

        _, session = self.parse_builder(builder)
        rendered = render_markdown(session, include_source_comments=True)

        self.assertIn("<!-- source_line:", rendered)
        self.assertNotIn("ordinal:", rendered)

    def test_markdown_rebases_nested_containers_and_setext_headings(self) -> None:
        fence = chr(96) * 3
        user_text = (
            f"> {fence}python\n"
            f"> # blockquote code\n"
            f"> {fence}\n\n"
            f"- {fence}text\n"
            "  # list code\n"
            f"  {fence}\n\n"
            "Setext H1\n===\n\n"
            "Setext H2\n---\n\n"
            "- # list heading\n\n"
            "#### deep heading\n\n"
            "paragraph\n\n---\n\nnext"
        )
        builder = EventBuilder()
        builder.meta()
        complete_turn(builder, "turn-1", user_text, "answer")
        _, session = self.parse_builder(builder)

        rendered = render_markdown(session)
        self.assertIn(f"> {fence}python\n> # blockquote code\n> {fence}", rendered)
        self.assertIn(f"- {fence}text\n  # list code\n  {fence}", rendered)
        self.assertIn("#### Setext H1", rendered)
        self.assertIn("##### Setext H2", rendered)
        self.assertIn("- #### list heading", rendered)
        self.assertIn("###### deep heading", rendered)
        self.assertIn("\n---\n\nnext", rendered)

    def test_json_renderer_exposes_canonical_model(self) -> None:
        builder = EventBuilder()
        builder.meta()
        complete_turn(builder, "turn-1", "用户", "回答")
        _, session = self.parse_builder(builder)

        data = json.loads(render_json(session))
        self.assertEqual(data["format_version"], 1)
        self.assertEqual(data["session"]["session_id"], "session-test")
        self.assertEqual(data["turns"][0]["user_messages"][0]["text"], "用户")
        self.assertEqual(data["turns"][0]["final_answer"]["text"], "回答")

    def test_stdout_contains_only_the_requested_document(self) -> None:
        builder = EventBuilder()
        builder.meta()
        complete_turn(builder, "turn-1", "用户", "回答")
        path, _ = self.parse_builder(builder)

        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            exit_code = main(["replay", str(path), "--stdout"])

        self.assertEqual(exit_code, 0)
        self.assertIn("# Codex Session Replay", stdout.getvalue())
        self.assertIn("用户", stdout.getvalue())
        self.assertNotIn("wrote:", stdout.getvalue())
        self.assertIn("wrote: stdout", stderr.getvalue())

        traced = io.StringIO()
        with contextlib.redirect_stdout(traced), contextlib.redirect_stderr(io.StringIO()):
            exit_code = main(
                ["replay", str(path), "--stdout", "--with-source-comments"]
            )
        self.assertEqual(exit_code, 0)
        self.assertIn("<!-- source_line:", traced.getvalue())

    def test_empty_session_is_an_error(self) -> None:
        builder = EventBuilder()
        builder.meta()
        builder.add("turn_context", {"type": "turn_context"})
        path = self.root / "empty.jsonl"
        write_events(path, builder.events)
        with self.assertRaises(EmptySessionError):
            parse_session(path)

    def test_missing_session_meta_and_task_complete_fallback_are_supported(self) -> None:
        builder = EventBuilder()
        builder.task_started("turn-1")
        builder.user("turn-1", "user", message_id="user-1")
        builder.task_complete("turn-1", "fallback final")
        _, session = self.parse_builder(builder)

        self.assertIsNone(session.metadata.session_id)
        self.assertEqual(session.turns[0].final_answer.text, "fallback final")
        self.assertEqual(session.turns[0].final_answer.source_kind, "task_complete")

    def test_unknown_non_string_event_type_is_ignored(self) -> None:
        builder = EventBuilder()
        builder.meta()
        builder.add(["future", "event"], {"type": "future_payload"})
        complete_turn(builder, "turn-1", "user", "answer")

        _, session = self.parse_builder(builder)
        self.assertEqual(session.statistics.unknown_event_count, 1)
        self.assertEqual(session.turns[0].final_answer.text, "answer")

    def test_split_turns_respect_boundaries(self) -> None:
        builder = EventBuilder()
        builder.meta()
        for index in range(3):
            complete_turn(builder, f"turn-{index}", f"user-{index}", f"answer-{index}")
        path = self.root / "split.jsonl"
        write_events(path, builder.events)
        output_dir = self.root / "bundle"

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            exit_code = main(
                [
                    "replay",
                    str(path),
                    "--split-turns",
                    "2",
                    "-o",
                    str(output_dir),
                ]
            )
        self.assertEqual(exit_code, 0)
        self.assertTrue((output_dir / "index.md").is_file())
        self.assertTrue((output_dir / "metadata.json").is_file())
        first = (output_dir / "part-001.md").read_text(encoding="utf-8")
        second = (output_dir / "part-002.md").read_text(encoding="utf-8")
        self.assertIn("user-0", first)
        self.assertIn("user-1", first)
        self.assertNotIn("user-2", first)
        self.assertIn("user-2", second)
        self.assertIn("answer-2", second)

    def test_claude_code_session_filters_tools_and_ide_context(self) -> None:
        events = [
            {
                "type": "mode",
                "mode": "default",
                "sessionId": "claude-session",
            },
            {
                "type": "user",
                "uuid": "user-1",
                "sessionId": "claude-session",
                "timestamp": "2026-08-26T00:00:01Z",
                "cwd": "/tmp/project",
                "version": "1.2.3",
                "message": {
                    "role": "user",
                    "content": [
                        {
                            "type": "text",
                            "text": "<ide_opened_file>ignore this IDE context</ide_opened_file>",
                        },
                        {"type": "text", "text": "请检查这个项目"},
                    ],
                },
            },
            {
                "type": "assistant",
                "uuid": "assistant-thinking-1",
                "sessionId": "claude-session",
                "timestamp": "2026-08-26T00:00:02Z",
                "message": {
                    "id": "message-1",
                    "role": "assistant",
                    "model": "claude-test",
                    "content": [{"type": "thinking", "thinking": "do not keep"}],
                    "stop_reason": "tool_use",
                },
            },
            {
                "type": "assistant",
                "uuid": "assistant-tool-1",
                "sessionId": "claude-session",
                "timestamp": "2026-08-26T00:00:03Z",
                "message": {
                    "id": "message-2",
                    "role": "assistant",
                    "content": [
                        {"type": "text", "text": "先读取项目文件"},
                        {"type": "tool_use", "id": "tool-1", "name": "Read", "input": {}},
                    ],
                    "stop_reason": "tool_use",
                },
            },
            {
                "type": "user",
                "uuid": "tool-result-1",
                "sessionId": "claude-session",
                "sourceToolAssistantUUID": "assistant-tool-1",
                "message": {
                    "role": "user",
                    "content": [
                        {"type": "tool_result", "tool_use_id": "tool-1", "content": "noise"}
                    ],
                },
            },
            {
                "type": "assistant",
                "uuid": "assistant-final-1",
                "sessionId": "claude-session",
                "timestamp": "2026-08-26T00:00:04Z",
                "message": {
                    "id": "message-3",
                    "role": "assistant",
                    "content": [{"type": "text", "text": "检查完成。"}],
                    "stop_reason": "end_turn",
                },
            },
            {
                "type": "user",
                "uuid": "command-noise",
                "sessionId": "claude-session",
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "<command-name>/config</command-name>"}],
                },
            },
            {
                "type": "user",
                "uuid": "user-2",
                "sessionId": "claude-session",
                "timestamp": "2026-08-26T00:00:05Z",
                "message": {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "<ide_selection>ignore selected code</ide_selection>"},
                        {"type": "text", "text": "继续说明结果"},
                    ],
                },
            },
            {
                "type": "assistant",
                "uuid": "assistant-final-2",
                "sessionId": "claude-session",
                "timestamp": "2026-08-26T00:00:06Z",
                "message": {
                    "id": "message-4",
                    "role": "assistant",
                    "content": [{"type": "text", "text": "第二个结果。"}],
                    "stop_reason": "end_turn",
                },
            },
        ]
        path = self.root / "claude-session.jsonl"
        write_events(path, events)

        session = parse_session(path)

        self.assertEqual(session.metadata.source_format, "claude")
        self.assertEqual(session.metadata.session_id, "claude-session")
        self.assertEqual(session.metadata.model, "claude-test")
        self.assertEqual([turn.turn_id for turn in session.turns], ["user-1", "user-2"])
        self.assertEqual(
            [message.text for turn in session.turns for message in turn.user_messages],
            ["请检查这个项目", "继续说明结果"],
        )
        self.assertEqual(
            [turn.final_answer.text for turn in session.turns if turn.final_answer is not None],
            ["检查完成。", "第二个结果。"],
        )
        self.assertEqual(session.statistics.final_answer_count, 2)
        self.assertEqual(session.statistics.unfinished_turn_count, 0)
        markdown = render_markdown(session)
        self.assertIn("# Claude Code Session Replay", markdown)
        self.assertIn("请检查这个项目", markdown)
        self.assertIn("第二个结果。", markdown)
        self.assertNotIn("ignore this IDE context", markdown)
        self.assertNotIn("先读取项目文件", markdown)
        self.assertNotIn("noise", markdown)
        self.assertNotIn("/config", markdown)

        canonical = json.loads(render_json(session))
        self.assertEqual(canonical["session"]["source_format"], "claude")

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(io.StringIO()):
            exit_code = main(
                [
                    "replay",
                    str(path),
                    "--stdout",
                    "--source-format",
                    "claude",
                ]
            )
        self.assertEqual(exit_code, 0)
        self.assertIn("# Claude Code Session Replay", stdout.getvalue())

    def test_claude_code_unfinished_tool_turn_is_not_promoted_to_final(self) -> None:
        events = [
            {
                "type": "user",
                "uuid": "user-open",
                "sessionId": "claude-open",
                "message": {"role": "user", "content": "继续未完成任务"},
            },
            {
                "type": "assistant",
                "uuid": "assistant-open",
                "sessionId": "claude-open",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "我先检查一下"}],
                    "stop_reason": "tool_use",
                },
            },
        ]
        path = self.root / "claude-open.jsonl"
        write_events(path, events)

        session = parse_session(path)

        self.assertEqual(len(session.turns), 1)
        self.assertIsNone(session.turns[0].final_answer)
        self.assertEqual(session.statistics.unfinished_turn_count, 1)


if __name__ == "__main__":
    unittest.main()
