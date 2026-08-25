"""Streaming parser for Claude Code JSONL session logs."""

from __future__ import annotations

import json
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .model import (
    CleanSession,
    CleanTurn,
    FinalAnswer,
    SessionMetadata,
    SessionStatistics,
    UserMessage,
)
from .parser import EmptySessionError, MalformedJSONError, SessionParseError


CLAUDE_TOP_LEVEL_TYPES = {
    "assistant",
    "attachment",
    "atis-latch",
    "ai-title",
    "custom-title",
    "file-history-delta",
    "file-history-snapshot",
    "last-prompt",
    "mode",
    "permission-mode",
    "progress",
    "queue-operation",
    "summary",
    "system",
    "user",
}

CLAUDE_RUNTIME_USER_MARKERS = (
    "<ide_opened_file>",
    "<ide_selection>",
    "<task-notification>",
    "<fork-boilerplate>",
    "<local-command-caveat>",
    "<command-name>",
    "<local-command-stdout>",
    "<bash-input>",
    "<bash-stdout>",
)

CLAUDE_FINAL_STOP_REASONS = {"end_turn", "stop_sequence"}


@dataclass
class _FinalCandidate:
    text: str
    timestamp: str | None
    source_line: int
    message_id: str | None
    stop_reason: str | None


@dataclass
class _TurnAccumulator:
    turn_id: str | None
    user_messages: list[UserMessage] = field(default_factory=list)
    final_candidates: list[_FinalCandidate] = field(default_factory=list)
    started_at: str | None = None


def _counter_key(value: Any) -> str:
    return "<missing>" if value is None else str(value)


def _string(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def _timestamp(event: dict[str, Any]) -> str | None:
    value = event.get("timestamp")
    return value if isinstance(value, str) else None


def _message(event: dict[str, Any]) -> dict[str, Any] | None:
    value = event.get("message")
    return value if isinstance(value, dict) else None


def _text_blocks(message: dict[str, Any]) -> list[str]:
    content = message.get("content")
    values = content if isinstance(content, list) else [content]
    result: list[str] = []
    for value in values:
        if isinstance(value, str):
            result.append(value)
            continue
        if not isinstance(value, dict) or value.get("type") != "text":
            continue
        text = value.get("text")
        if isinstance(text, str):
            result.append(text)
    return result


def _is_runtime_user_text(text: str) -> bool:
    stripped = text.lstrip()
    return any(stripped.startswith(marker) for marker in CLAUDE_RUNTIME_USER_MARKERS)


def _extract_user_text(message: dict[str, Any]) -> str | None:
    parts = [text for text in _text_blocks(message) if not _is_runtime_user_text(text)]
    return "".join(parts) if parts else None


def _extract_assistant_text(message: dict[str, Any]) -> str | None:
    parts = _text_blocks(message)
    return "".join(parts) if parts else None


class _ClaudeStreamingParser:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.metadata = SessionMetadata(
            session_id=None,
            started_at=None,
            cwd=None,
            model=None,
            source_file=str(path.resolve()),
            source_format="claude",
        )
        self.turns: list[_TurnAccumulator] = []
        self.current_turn: _TurnAccumulator | None = None
        self.warnings: list[str] = []
        self.strict_errors: list[str] = []
        self._seen_event_keys: dict[tuple[str, str], str] = {}
        self._canonical_source_lines: set[int] = set()
        self.duplicate_event_count = 0
        self.unknown_event_count = 0
        self.event_type_counts: Counter[str] = Counter()
        self.payload_type_counts: Counter[str] = Counter()
        self.source_line_count = 0

    def parse(self) -> CleanSession:
        try:
            source_bytes = self.path.stat().st_size
        except OSError:
            source_bytes = None

        with self.path.open("r", encoding="utf-8-sig", newline="") as handle:
            for line_number, line in enumerate(handle, 1):
                self.source_line_count = line_number
                try:
                    event = json.loads(line)
                except json.JSONDecodeError as error:
                    raise MalformedJSONError(self.path, line_number, error) from error
                self._consume_event(event, line_number)

        self._finish_current_turn()
        session = self._build_session(source_bytes)
        if not any(turn.user_messages or turn.final_answer for turn in session.turns):
            raise EmptySessionError(
                f"{self.path}: no UserMessage or final_answer could be extracted"
            )
        return session

    def _consume_event(self, event: Any, line_number: int) -> None:
        if not isinstance(event, dict):
            self.unknown_event_count += 1
            return

        event_type = event.get("type")
        self.event_type_counts[_counter_key(event_type)] += 1
        if not isinstance(event_type, str) or event_type not in CLAUDE_TOP_LEVEL_TYPES:
            self.unknown_event_count += 1
            return

        duplicate_key = self._duplicate_key(event)
        if duplicate_key is not None:
            fingerprint = json.dumps(
                event, ensure_ascii=False, sort_keys=True, separators=(",", ":")
            )
            previous = self._seen_event_keys.get(duplicate_key)
            if previous is not None:
                self.duplicate_event_count += 1
                if previous != fingerprint:
                    self._warn(
                        f"line {line_number}: duplicate event key {duplicate_key!r} has different content"
                    )
                return
            self._seen_event_keys[duplicate_key] = fingerprint

        self._observe_metadata(event)
        if event_type == "user":
            self._consume_user(event, line_number)
        elif event_type == "assistant":
            self._consume_assistant(event, line_number)

    def _duplicate_key(self, event: dict[str, Any]) -> tuple[str, str] | None:
        event_type = event.get("type")
        event_id = _string(event.get("uuid"))
        if isinstance(event_type, str) and event_id is not None:
            return event_type, event_id
        return None

    def _observe_metadata(self, event: dict[str, Any]) -> None:
        session_id = _string(event.get("sessionId") or event.get("session_id"))
        if self.metadata.session_id is None and session_id is not None:
            self.metadata.session_id = session_id

        timestamp = _timestamp(event)
        if self.metadata.started_at is None and timestamp is not None:
            self.metadata.started_at = timestamp

        cwd = _string(event.get("cwd"))
        if self.metadata.cwd is None and cwd is not None:
            self.metadata.cwd = cwd

        version = _string(event.get("version"))
        if self.metadata.cli_version is None and version is not None:
            self.metadata.cli_version = version

        message = _message(event)
        if message is not None and self.metadata.model is None:
            self.metadata.model = _string(message.get("model"))

    def _consume_user(self, event: dict[str, Any], line_number: int) -> None:
        message = _message(event)
        if message is None or _string(message.get("role")) != "user":
            return

        text = _extract_user_text(message)
        if text is None:
            return

        self._finish_current_turn()
        turn_id = _string(event.get("uuid"))
        turn = _TurnAccumulator(turn_id=turn_id, started_at=_timestamp(event))
        turn.user_messages.append(
            UserMessage(
                text=text,
                timestamp=_timestamp(event),
                ordinal=None,
                turn_id=turn_id,
                source_line=line_number,
                message_id=_string(event.get("uuid")),
            )
        )
        self.current_turn = turn

    def _consume_assistant(self, event: dict[str, Any], line_number: int) -> None:
        message = _message(event)
        if message is None or _string(message.get("role")) != "assistant":
            return

        text = _extract_assistant_text(message)
        if text is None:
            return

        if self.current_turn is None:
            self.current_turn = _TurnAccumulator(turn_id=None)

        self.current_turn.final_candidates.append(
            _FinalCandidate(
                text=text,
                timestamp=_timestamp(event),
                source_line=line_number,
                message_id=_string(message.get("id")) or _string(event.get("uuid")),
                stop_reason=_string(message.get("stop_reason")),
            )
        )

    def _finish_current_turn(self) -> None:
        if self.current_turn is None:
            return
        self.turns.append(self.current_turn)
        self.current_turn = None

    def _choose_final(
        self, turn: _TurnAccumulator
    ) -> tuple[_FinalCandidate, str] | None:
        if not turn.final_candidates:
            return None

        explicit = [
            candidate
            for candidate in turn.final_candidates
            if candidate.stop_reason in CLAUDE_FINAL_STOP_REASONS
        ]
        if explicit:
            chosen = explicit[-1]
            source_kind = "claude_assistant_final"
        else:
            chosen = turn.final_candidates[-1]
            if chosen.stop_reason == "tool_use":
                return None
            source_kind = "claude_assistant_fallback"
            self._warn(
                f"turn {turn.turn_id or '<unknown>'} had no explicit final stop reason; "
                "used the last assistant text"
            )

        texts = {candidate.text for candidate in explicit or turn.final_candidates}
        if len(texts) > 1:
            message = (
                f"turn {turn.turn_id or '<unknown>'} has inconsistent Claude final answer sources"
            )
            self._warn(message)
            self.strict_errors.append(message)

        return chosen, source_kind

    def _build_session(self, source_bytes: int | None) -> CleanSession:
        clean_turns: list[CleanTurn] = []
        for accumulator in self.turns:
            chosen = self._choose_final(accumulator)
            final_answer: FinalAnswer | None = None
            completed_at: str | None = None
            if chosen is not None:
                candidate, source_kind = chosen
                final_answer = FinalAnswer(
                    text=candidate.text,
                    timestamp=candidate.timestamp,
                    ordinal=None,
                    turn_id=accumulator.turn_id,
                    source_line=candidate.source_line,
                    source_kind=source_kind,
                    message_id=candidate.message_id,
                )
                completed_at = candidate.timestamp
                self._canonical_source_lines.add(candidate.source_line)

            if accumulator.user_messages and final_answer is None:
                self._warn(
                    f"turn {accumulator.turn_id or '<unknown>'} has UserMessage(s) but no final answer"
                )

            self._canonical_source_lines.update(
                message.source_line for message in accumulator.user_messages
            )
            clean_turns.append(
                CleanTurn(
                    turn_id=accumulator.turn_id,
                    user_messages=accumulator.user_messages,
                    final_answer=final_answer,
                    started_at=accumulator.started_at,
                    completed_at=completed_at,
                    first_ordinal=None,
                )
            )

        statistics = SessionStatistics(
            source_bytes=source_bytes,
            source_line_count=self.source_line_count,
            clean_turn_count=len(clean_turns),
            user_message_count=sum(len(turn.user_messages) for turn in clean_turns),
            final_answer_count=sum(
                1 for turn in clean_turns if turn.final_answer is not None
            ),
            unfinished_turn_count=sum(
                1 for turn in clean_turns if turn.final_answer is None
            ),
            ignored_event_count=max(
                0, self.source_line_count - len(self._canonical_source_lines)
            ),
            canonical_source_line_count=len(self._canonical_source_lines),
            duplicate_event_count=self.duplicate_event_count,
            unknown_event_count=self.unknown_event_count,
            event_type_counts=dict(self.event_type_counts),
            payload_type_counts=dict(self.payload_type_counts),
            warnings_count=len(self.warnings),
        )
        return CleanSession(
            metadata=self.metadata,
            turns=clean_turns,
            statistics=statistics,
            warnings=self.warnings,
            strict_errors=self.strict_errors,
        )

    def _warn(self, message: str) -> None:
        if message not in self.warnings:
            self.warnings.append(message)


def parse_claude_session(path: str | Path) -> CleanSession:
    """Parse one Claude Code JSONL session into the canonical clean model."""

    source_path = Path(path)
    if not source_path.is_file():
        raise SessionParseError(
            f"input session does not exist or is not a file: {source_path}"
        )
    return _ClaudeStreamingParser(source_path).parse()
