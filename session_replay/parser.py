"""Streaming parser for the small, stable subset of Codex session JSONL."""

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


class SessionParseError(Exception):
    """Base class for input and extraction failures."""


class MalformedJSONError(SessionParseError):
    """Raised when one JSONL line is not valid JSON."""

    def __init__(self, path: Path, line_number: int, error: json.JSONDecodeError) -> None:
        self.path = path
        self.line_number = line_number
        self.error = error
        super().__init__(self.__str__())

    def __str__(self) -> str:
        return f"{self.path}:{self.line_number}: malformed JSON: {self.error.msg}"


class EmptySessionError(SessionParseError):
    """Raised when a valid JSONL file contains no extractable conversation."""


@dataclass
class _FinalCandidate:
    text: str
    timestamp: str | None
    ordinal: int | None
    source_line: int
    source_kind: str
    message_id: str | None
    explicit_turn_id: str | None = None


@dataclass
class _TurnAccumulator:
    key: tuple[str, int | str]
    turn_id: str | None
    user_messages: list[UserMessage] = field(default_factory=list)
    final_candidates: list[_FinalCandidate] = field(default_factory=list)
    started_at: str | None = None
    completed_at: str | None = None
    first_ordinal: int | None = None

    def observe_ordinal(self, ordinal: int | None) -> None:
        if ordinal is None:
            return
        if self.first_ordinal is None or ordinal < self.first_ordinal:
            self.first_ordinal = ordinal


@dataclass
class _PendingResponseFinal:
    candidate: _FinalCandidate


@dataclass
class _ResponseUserCandidate:
    text: str
    timestamp: str | None
    ordinal: int | None
    source_line: int
    message_id: str | None
    explicit_turn_id: str | None


RUNTIME_USER_MESSAGE_PREFIXES = (
    "<turn_aborted>\nThe user interrupted the previous turn on purpose.",
)


KNOWN_TOP_LEVEL_TYPES = {
    "session_meta",
    "event_msg",
    "response_item",
    "turn_context",
    "world_state",
    "compacted",
}

SOURCE_PRIORITY = {
    "response_item": 1,
    "event_msg_agent_message": 2,
    "task_complete": 3,
}

INJECTED_USER_MARKERS = (
    "<environment_context>",
    "<permissions instructions>",
    "<skills_instructions>",
    "<collaboration_mode>",
    "<apps_instructions>",
    "<plugins_instructions>",
    "<model_switch>",
    "<codex_internal_context",
    "# AGENTS.md instructions",
)


def _counter_key(value: Any) -> str:
    return "<missing>" if value is None else str(value)


def _string_id(value: Any) -> str | None:
    return value if isinstance(value, str) else None


def _event_timestamp(event: dict[str, Any]) -> str | None:
    timestamp = event.get("timestamp")
    return timestamp if isinstance(timestamp, str) else None


def _event_ordinal(event: dict[str, Any]) -> int | None:
    ordinal = event.get("ordinal")
    return ordinal if isinstance(ordinal, int) else None


def _payload_turn_id(event: dict[str, Any], payload: dict[str, Any]) -> str | None:
    for value in (payload.get("turn_id"), event.get("turn_id")):
        if isinstance(value, str) and value:
            return value
    return None


def _extract_text(value: Any) -> str | None:
    """Extract only existing text fields without trimming or normalizing them."""

    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        text = value.get("text")
        return text if isinstance(text, str) else None
    if isinstance(value, list):
        parts: list[str] = []
        found_text = False
        for part in value:
            if not isinstance(part, dict):
                continue
            text = part.get("text")
            if isinstance(text, str):
                found_text = True
                parts.append(text)
        return "".join(parts) if found_text else None
    return None


def _metadata_turn_id(payload: dict[str, Any]) -> str | None:
    direct = payload.get("turn_id")
    if isinstance(direct, str) and direct:
        return direct
    for key in ("internal_chat_message_metadata_passthrough", "metadata"):
        metadata = payload.get(key)
        if isinstance(metadata, dict):
            candidate = metadata.get("turn_id")
            if isinstance(candidate, str) and candidate:
                return candidate
    return None


class _StreamingParser:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.metadata = SessionMetadata(
            session_id=None,
            started_at=None,
            cwd=None,
            model=None,
            source_file=str(path.resolve()),
        )
        self.turns: dict[tuple[str, int | str], _TurnAccumulator] = {}
        self._next_missing_turn = 1
        self._message_to_turn: dict[str, tuple[str, int | str]] = {}
        self._pending_response_finals: list[_PendingResponseFinal] = []
        self._pending_event_finals: list[_FinalCandidate] = []
        self._response_user_candidates: list[_ResponseUserCandidate] = []
        self._canonical_user_count = 0
        self._seen_event_keys: dict[tuple[Any, ...], str] = {}
        self._canonical_source_lines: set[int] = set()
        self.warnings: list[str] = []
        self.strict_errors: list[str] = []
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

        self._resolve_pending_response_finals()
        self._resolve_pending_event_finals()
        self._resolve_response_user_fallback()
        clean_session = self._build_clean_session(source_bytes)
        if not any(turn.user_messages or turn.final_answer for turn in clean_session.turns):
            raise EmptySessionError(
                f"{self.path}: no UserMessage or final_answer could be extracted"
            )
        return clean_session

    def _consume_event(self, event: Any, line_number: int) -> None:
        if not isinstance(event, dict):
            self.unknown_event_count += 1
            return

        top_type = event.get("type")
        self.event_type_counts[_counter_key(top_type)] += 1
        payload = event.get("payload")
        if isinstance(payload, dict):
            self.payload_type_counts[_counter_key(payload.get("type"))] += 1
        else:
            payload = {}

        duplicate_key = self._duplicate_key(event, payload)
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

        if not isinstance(top_type, str) or top_type not in KNOWN_TOP_LEVEL_TYPES:
            self.unknown_event_count += 1
            return

        if top_type == "session_meta":
            self._consume_session_meta(event, payload)
        elif top_type == "event_msg":
            self._consume_event_msg(event, payload, line_number)
        elif top_type == "response_item":
            self._consume_response_item(event, payload, line_number)
        # turn_context, world_state and compacted are deliberately ignored.

    def _duplicate_key(
        self, event: dict[str, Any], payload: dict[str, Any]
    ) -> tuple[Any, ...] | None:
        top_type = event.get("type")
        payload_type = payload.get("type")
        if top_type == "response_item":
            message_id = _string_id(payload.get("id"))
            return (top_type, message_id) if message_id else None
        if top_type == "event_msg":
            item = payload.get("item")
            if isinstance(item, dict):
                item_id = _string_id(item.get("id"))
                if item_id:
                    return (top_type, payload_type, item_id)
            if isinstance(payload_type, str) and payload_type in {
                "task_started",
                "task_complete",
            }:
                turn_id = _payload_turn_id(event, payload)
                if turn_id:
                    return (top_type, payload_type, turn_id)
        if top_type == "session_meta":
            session_id = _string_id(payload.get("session_id") or payload.get("id"))
            if session_id:
                return (top_type, session_id)
        return None

    def _consume_session_meta(
        self, event: dict[str, Any], payload: dict[str, Any]
    ) -> None:
        if self.metadata.session_id is not None:
            return
        self.metadata = SessionMetadata(
            session_id=_string_id(payload.get("session_id") or payload.get("id")),
            started_at=(
                payload.get("timestamp")
                if isinstance(payload.get("timestamp"), str)
                else _event_timestamp(event)
            ),
            cwd=payload.get("cwd") if isinstance(payload.get("cwd"), str) else None,
            model=(
                payload.get("model")
                if isinstance(payload.get("model"), str)
                else payload.get("model_provider")
                if isinstance(payload.get("model_provider"), str)
                else None
            ),
            source_file=str(self.path.resolve()),
            cli_version=(
                payload.get("cli_version")
                if isinstance(payload.get("cli_version"), str)
                else None
            ),
            model_provider=(
                payload.get("model_provider")
                if isinstance(payload.get("model_provider"), str)
                else None
            ),
        )

    def _consume_event_msg(
        self, event: dict[str, Any], payload: dict[str, Any], line_number: int
    ) -> None:
        payload_type = payload.get("type")
        turn_id = _payload_turn_id(event, payload)
        if payload_type == "task_started":
            turn = self._get_turn(turn_id, allow_active_fallback=False)
            turn.started_at = _event_timestamp(event) or turn.started_at
            turn.observe_ordinal(_event_ordinal(event))
            return

        if payload_type == "task_complete":
            turn = self._get_turn(turn_id, allow_active_fallback=True)
            turn.completed_at = _event_timestamp(event) or turn.completed_at
            turn.observe_ordinal(_event_ordinal(event))
            last_agent_message = payload.get("last_agent_message")
            if isinstance(last_agent_message, str):
                self._add_final_candidate(
                    turn,
                    _FinalCandidate(
                        text=last_agent_message,
                        timestamp=_event_timestamp(event),
                        ordinal=_event_ordinal(event),
                        source_line=line_number,
                        source_kind="task_complete",
                        message_id=None,
                        explicit_turn_id=turn.turn_id,
                    ),
                )
            return

        if payload_type == "turn_aborted":
            # An aborted turn is closed for association purposes, even though
            # it remains unfinished because no final answer was recorded.
            turn = self._get_turn(turn_id, allow_active_fallback=False)
            turn.completed_at = _event_timestamp(event) or turn.completed_at
            turn.observe_ordinal(_event_ordinal(event))
            return

        if payload_type == "user_message":
            text = _extract_text(payload.get("message"))
            if text is None:
                self._warn(f"line {line_number}: user_message has no text content")
                return
            if any(text.startswith(prefix) for prefix in RUNTIME_USER_MESSAGE_PREFIXES):
                return
            linked_turn_id = turn_id or self._find_response_user_turn_id(text, line_number)
            turn = self._get_turn(
                linked_turn_id,
                allow_active_fallback=True,
                warn_on_active_fallback=False,
            )
            self._append_user_message(
                turn,
                text=text,
                timestamp=_event_timestamp(event),
                ordinal=_event_ordinal(event),
                source_line=line_number,
                message_id=None,
                line_number=line_number,
            )
            return

        if payload_type == "agent_message":
            if payload.get("phase") != "final_answer":
                return
            message_value = (
                payload["message"] if "message" in payload else payload.get("content")
            )
            text = _extract_text(message_value)
            if text is None:
                self._warn(f"line {line_number}: final agent_message has no text content")
                return
            candidate = _FinalCandidate(
                text=text,
                timestamp=_event_timestamp(event),
                ordinal=_event_ordinal(event),
                source_line=line_number,
                source_kind="event_msg_agent_message",
                message_id=_string_id(payload.get("id")),
                explicit_turn_id=turn_id,
            )
            if turn_id is None:
                # In the current event stream agent_message omits turn_id,
                # while the adjacent response_item final_answer carries it.
                # Defer association until all response items have been read.
                self._pending_event_finals.append(candidate)
                return
            self._add_final_candidate(self._get_turn(turn_id, allow_active_fallback=False), candidate)
            return

        if payload_type != "item_completed":
            return
        item = payload.get("item")
        if not isinstance(item, dict):
            return

        item_type = item.get("type")
        item_id = _string_id(item.get("id"))
        if item_type == "UserMessage":
            text = _extract_text(item.get("content"))
            if text is None:
                self._warn(f"line {line_number}: UserMessage has no text content")
                return
            turn = self._get_turn(turn_id, allow_active_fallback=True)
            self._append_user_message(
                turn,
                text=text,
                timestamp=_event_timestamp(event),
                ordinal=_event_ordinal(event),
                source_line=line_number,
                message_id=item_id,
                line_number=line_number,
            )
            return

        if item_type == "AgentMessage" and item.get("phase") == "final_answer":
            text = _extract_text(item.get("content"))
            if text is None:
                self._warn(f"line {line_number}: final AgentMessage has no text content")
                return
            turn = self._get_turn(turn_id, allow_active_fallback=True)
            if item_id:
                self._remember_message_turn(item_id, turn, line_number)
            self._add_final_candidate(
                turn,
                _FinalCandidate(
                    text=text,
                    timestamp=_event_timestamp(event),
                    ordinal=_event_ordinal(event),
                    source_line=line_number,
                    source_kind="event_msg_agent_message",
                    message_id=item_id,
                    explicit_turn_id=turn.turn_id,
                ),
            )

    def _consume_response_item(
        self, event: dict[str, Any], payload: dict[str, Any], line_number: int
    ) -> None:
        if payload.get("type") == "message" and payload.get("role") == "user":
            text = _extract_text(payload.get("content"))
            if text is not None:
                self._response_user_candidates.append(
                    _ResponseUserCandidate(
                        text=text,
                        timestamp=_event_timestamp(event),
                        ordinal=_event_ordinal(event),
                        source_line=line_number,
                        message_id=_string_id(payload.get("id")),
                        explicit_turn_id=_metadata_turn_id(payload),
                    )
                )
            return
        if not (
            payload.get("type") == "message"
            and payload.get("role") == "assistant"
            and payload.get("phase") == "final_answer"
        ):
            return
        text = _extract_text(payload.get("content"))
        if text is None:
            self._warn(f"line {line_number}: response_item final_answer has no text content")
            return
        candidate = _FinalCandidate(
            text=text,
            timestamp=_event_timestamp(event),
            ordinal=_event_ordinal(event),
            source_line=line_number,
            source_kind="response_item",
            message_id=_string_id(payload.get("id")),
            explicit_turn_id=_metadata_turn_id(payload),
        )
        turn_key = None
        if candidate.message_id:
            turn_key = self._message_to_turn.get(candidate.message_id)
        if turn_key is None and candidate.explicit_turn_id:
            explicit_key = ("id", candidate.explicit_turn_id)
            if explicit_key in self.turns:
                turn_key = explicit_key
        if turn_key is None:
            self._pending_response_finals.append(_PendingResponseFinal(candidate))
            return
        self._add_final_candidate(self.turns[turn_key], candidate)

    def _resolve_pending_response_finals(self) -> None:
        remaining: list[_PendingResponseFinal] = []
        for pending in self._pending_response_finals:
            candidate = pending.candidate
            turn_key = None
            if candidate.message_id:
                turn_key = self._message_to_turn.get(candidate.message_id)
            if turn_key is None and candidate.explicit_turn_id:
                explicit_key = ("id", candidate.explicit_turn_id)
                if explicit_key in self.turns:
                    turn_key = explicit_key
            if turn_key is None:
                matching_task_completes = [
                    turn
                    for turn in self.turns.values()
                    if any(
                        final.source_kind == "task_complete"
                        and final.text == candidate.text
                        for final in turn.final_candidates
                    )
                ]
                if matching_task_completes:
                    turn = min(
                        matching_task_completes,
                        key=lambda item: min(
                            abs(final.source_line - candidate.source_line)
                            for final in item.final_candidates
                            if final.source_kind == "task_complete"
                            and final.text == candidate.text
                        ),
                    )
                    self._add_final_candidate(turn, candidate)
                    continue
            if turn_key is None:
                candidates = [
                    turn
                    for turn in self.turns.values()
                    if turn.turn_id is not None
                    and turn.user_messages
                    and not turn.final_candidates
                    and turn.completed_at is None
                ]
                if len(candidates) == 1:
                    turn = candidates[0]
                    self._warn(
                        f"line {candidate.source_line}: response_item final_answer had no turn link; "
                        f"attached to the only open turn {turn.turn_id}"
                    )
                    self._add_final_candidate(turn, candidate)
                    continue
            if turn_key is None or turn_key not in self.turns:
                remaining.append(pending)
                continue
            self._add_final_candidate(self.turns[turn_key], candidate)

        for pending in remaining:
            candidate = pending.candidate
            if candidate.explicit_turn_id is not None:
                self._add_final_candidate(
                    self._get_turn(candidate.explicit_turn_id, allow_active_fallback=False),
                    candidate,
                )
                continue
            self._warn(
                f"line {candidate.source_line}: could not associate response_item final_answer "
                f"{candidate.message_id or '<without id>'} with a turn"
            )

    def _find_response_user_turn_id(self, text: str, line_number: int) -> str | None:
        candidates = [
            candidate
            for candidate in self._response_user_candidates
            if candidate.explicit_turn_id is not None and candidate.source_line < line_number
        ]
        exact = [candidate for candidate in candidates if candidate.text == text]
        if exact:
            return max(exact, key=lambda candidate: candidate.source_line).explicit_turn_id
        if len(text) < 4:
            return None
        containing = [candidate for candidate in candidates if text in candidate.text]
        if not containing:
            return None
        return max(containing, key=lambda candidate: candidate.source_line).explicit_turn_id

    def _resolve_pending_event_finals(self) -> None:
        if not self._pending_event_finals:
            return

        linked_candidates: list[tuple[_FinalCandidate, _TurnAccumulator]] = []
        for turn in self.turns.values():
            for candidate in turn.final_candidates:
                if candidate.source_kind in {"response_item", "task_complete"}:
                    linked_candidates.append((candidate, turn))

        for pending in self._pending_event_finals:
            matches = [
                (candidate, turn)
                for candidate, turn in linked_candidates
                if candidate.text == pending.text
            ]
            if matches:
                candidate, turn = min(
                    matches,
                    key=lambda pair: abs(pair[0].source_line - pending.source_line),
                )
                self._add_final_candidate(
                    turn,
                    _FinalCandidate(
                        **{
                            **pending.__dict__,
                            "explicit_turn_id": turn.turn_id,
                        }
                    ),
                )
                continue

            if pending.explicit_turn_id is not None:
                self._add_final_candidate(
                    self._get_turn(pending.explicit_turn_id, allow_active_fallback=False),
                    pending,
                )
                continue

            turn = self._get_turn(None, allow_active_fallback=False)
            self._add_final_candidate(turn, pending)

    def _resolve_response_user_fallback(self) -> None:
        # response_item/role=user is not authoritative: this list also contains
        # harness-injected AGENTS/environment/developer context. Only use it if
        # this schema has no dedicated user_message/UserMessage events at all.
        if self._canonical_user_count > 0:
            return
        for candidate in self._response_user_candidates:
            if any(marker in candidate.text for marker in INJECTED_USER_MARKERS):
                continue
            turn_key = (
                self._key_for_turn_id(candidate.explicit_turn_id)
                if candidate.explicit_turn_id is not None
                else None
            )
            if turn_key is None:
                continue
            turn = self.turns[turn_key]
            self._append_user_message(
                turn,
                text=candidate.text,
                timestamp=candidate.timestamp,
                ordinal=candidate.ordinal,
                source_line=candidate.source_line,
                message_id=candidate.message_id,
                line_number=candidate.source_line,
            )

    def _append_user_message(
        self,
        turn: _TurnAccumulator,
        *,
        text: str,
        timestamp: str | None,
        ordinal: int | None,
        source_line: int,
        message_id: str | None,
        line_number: int,
    ) -> None:
        if message_id is not None and any(
            existing.message_id == message_id for existing in turn.user_messages
        ):
            return
        if message_id is None and any(
            existing.source_line == source_line and existing.text == text
            for existing in turn.user_messages
        ):
            return
        turn.user_messages.append(
            UserMessage(
                text=text,
                timestamp=timestamp,
                ordinal=ordinal,
                turn_id=turn.turn_id,
                source_line=source_line,
                message_id=message_id,
            )
        )
        self._canonical_user_count += 1
        turn.observe_ordinal(ordinal)
        if message_id is not None:
            self._remember_message_turn(message_id, turn, line_number)

    def _remember_message_turn(
        self, message_id: str, turn: _TurnAccumulator, line_number: int
    ) -> None:
        previous = self._message_to_turn.get(message_id)
        if previous is not None and previous != turn.key:
            self._warn(
                f"line {line_number}: message id {message_id} was associated with multiple turns"
            )
            return
        self._message_to_turn[message_id] = turn.key

    def _add_final_candidate(
        self, turn: _TurnAccumulator, candidate: _FinalCandidate
    ) -> None:
        signature = (
            candidate.source_kind,
            candidate.source_line,
            candidate.message_id,
            candidate.text,
        )
        if any(
            (
                existing.source_kind,
                existing.source_line,
                existing.message_id,
                existing.text,
            )
            == signature
            for existing in turn.final_candidates
        ):
            return
        turn.final_candidates.append(candidate)
        turn.observe_ordinal(candidate.ordinal)

    def _get_turn(
        self,
        turn_id: str | None,
        *,
        allow_active_fallback: bool,
        warn_on_active_fallback: bool = True,
    ) -> _TurnAccumulator:
        if turn_id is not None:
            key = self._key_for_turn_id(turn_id)
            return self.turns[key]
        if allow_active_fallback:
            active = [
                turn
                for turn in self.turns.values()
                if turn.turn_id is not None and turn.completed_at is None
            ]
            if len(active) == 1:
                if warn_on_active_fallback:
                    self._warn(
                        f"an event without turn_id was attached to the only open turn {active[0].turn_id}"
                    )
                return active[0]
        key = ("missing", self._next_missing_turn)
        self._next_missing_turn += 1
        turn = _TurnAccumulator(key=key, turn_id=None)
        self.turns[key] = turn
        self._warn("an event without turn_id created an unlinked turn")
        return turn

    def _key_for_turn_id(self, turn_id: str) -> tuple[str, int | str]:
        key = ("id", turn_id)
        if key not in self.turns:
            self.turns[key] = _TurnAccumulator(key=key, turn_id=turn_id)
        return key

    def _build_clean_session(self, source_bytes: int | None) -> CleanSession:
        clean_turns: list[CleanTurn] = []
        for accumulator in self.turns.values():
            accumulator.user_messages.sort(
                key=lambda message: (
                    message.ordinal if message.ordinal is not None else 2**63 - 1,
                    message.source_line,
                )
            )
            final_answer = self._choose_final(accumulator)
            if accumulator.user_messages and final_answer is None:
                self._warn(
                    f"turn {accumulator.turn_id or '<unknown>'} has UserMessage(s) but no final answer"
                )
            if final_answer is not None:
                self._canonical_source_lines.add(final_answer.source_line)
            self._canonical_source_lines.update(
                message.source_line for message in accumulator.user_messages
            )
            first_ordinal = accumulator.first_ordinal
            clean_turns.append(
                CleanTurn(
                    turn_id=accumulator.turn_id,
                    user_messages=accumulator.user_messages,
                    final_answer=final_answer,
                    started_at=accumulator.started_at,
                    completed_at=accumulator.completed_at,
                    first_ordinal=first_ordinal,
                )
            )

        # Some real Codex writers omit ordinal entirely. In that schema the
        # insertion order of ``self.turns`` is the source order; sorting by
        # turn_id would reorder the conversation. Use ordinal ordering only
        # when the input actually provides ordinals.
        if any(turn.first_ordinal is not None for turn in clean_turns):
            clean_turns.sort(
                key=lambda turn: (
                    turn.first_ordinal if turn.first_ordinal is not None else 2**63 - 1,
                    turn.turn_id or "",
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

    def _choose_final(self, turn: _TurnAccumulator) -> FinalAnswer | None:
        if not turn.final_candidates:
            return None
        texts = {candidate.text for candidate in turn.final_candidates}
        if len(texts) > 1:
            source_list = ", ".join(
                f"{candidate.source_kind}@line {candidate.source_line}"
                for candidate in turn.final_candidates
            )
            message = (
                f"turn {turn.turn_id or '<unknown>'} has inconsistent final answer sources: "
                f"{source_list}"
            )
            self._warn(message)
            self.strict_errors.append(message)

        chosen = min(
            turn.final_candidates,
            key=lambda candidate: (
                SOURCE_PRIORITY.get(candidate.source_kind, 99),
                candidate.ordinal if candidate.ordinal is not None else 2**63 - 1,
                candidate.source_line,
            ),
        )
        return FinalAnswer(
            text=chosen.text,
            timestamp=chosen.timestamp,
            ordinal=chosen.ordinal,
            turn_id=turn.turn_id,
            source_line=chosen.source_line,
            source_kind=chosen.source_kind,
            message_id=chosen.message_id,
        )

    def _warn(self, message: str) -> None:
        if message not in self.warnings:
            self.warnings.append(message)


def _parse_codex_session(path: str | Path) -> CleanSession:
    """Parse a Codex JSONL file with bounded raw-event memory."""

    source_path = Path(path)
    if not source_path.is_file():
        raise SessionParseError(f"input session does not exist or is not a file: {source_path}")
    return _StreamingParser(source_path).parse()


def _detect_source_format(path: Path) -> str:
    """Detect the source family from the first non-empty JSONL event."""

    from .claude_parser import CLAUDE_TOP_LEVEL_TYPES

    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        for line in handle:
            if not line.strip():
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                return "codex"
            if isinstance(event, dict) and event.get("type") in CLAUDE_TOP_LEVEL_TYPES:
                return "claude"
            return "codex"
    return "codex"


def parse_session(
    path: str | Path,
    *,
    source_format: str = "auto",
) -> CleanSession:
    """Parse a Codex or Claude Code JSONL file into the clean model."""

    if source_format not in {"auto", "codex", "claude"}:
        raise ValueError("source_format must be one of: auto, codex, claude")
    source_path = Path(path)
    if not source_path.is_file():
        raise SessionParseError(f"input session does not exist or is not a file: {source_path}")
    detected = _detect_source_format(source_path) if source_format == "auto" else source_format
    if detected == "claude":
        from .claude_parser import parse_claude_session

        return parse_claude_session(source_path)
    return _parse_codex_session(source_path)
