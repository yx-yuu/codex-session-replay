"""Canonical data model used between the JSONL parser and renderers."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


FORMAT_VERSION = 1


@dataclass
class SessionMetadata:
    """Metadata copied from the source session when it is available."""

    session_id: str | None
    started_at: str | None
    cwd: str | None
    model: str | None
    source_file: str
    cli_version: str | None = None
    model_provider: str | None = None
    source_format: str = "codex"


@dataclass
class UserMessage:
    """One original user message and its source pointer."""

    text: str
    timestamp: str | None
    ordinal: int | None
    turn_id: str | None
    source_line: int
    message_id: str | None = None


@dataclass
class FinalAnswer:
    """One canonical final answer selected from duplicate raw representations."""

    text: str
    timestamp: str | None
    ordinal: int | None
    turn_id: str | None
    source_line: int
    source_kind: str
    message_id: str | None = None


@dataclass
class CleanTurn:
    """A reconstructed task boundary."""

    turn_id: str | None
    user_messages: list[UserMessage] = field(default_factory=list)
    final_answer: FinalAnswer | None = None
    started_at: str | None = None
    completed_at: str | None = None
    first_ordinal: int | None = None

    @property
    def status(self) -> str:
        """Return the mechanical completion state of this turn."""

        return "complete" if self.final_answer is not None else "unfinished"


@dataclass
class SessionStatistics:
    """Read-only extraction statistics collected during streaming parsing."""

    source_bytes: int | None = None
    source_line_count: int = 0
    clean_turn_count: int = 0
    user_message_count: int = 0
    final_answer_count: int = 0
    unfinished_turn_count: int = 0
    ignored_event_count: int = 0
    canonical_source_line_count: int = 0
    duplicate_event_count: int = 0
    unknown_event_count: int = 0
    event_type_counts: dict[str, int] = field(default_factory=dict)
    payload_type_counts: dict[str, int] = field(default_factory=dict)
    warnings_count: int = 0
    output_bytes: int | None = None
    reduction_ratio: float | None = None

    def as_dict(self) -> dict[str, Any]:
        """Return a JSON-serializable representation."""

        return {
            "source_bytes": self.source_bytes,
            "output_bytes": self.output_bytes,
            "reduction_ratio": self.reduction_ratio,
            "source_line_count": self.source_line_count,
            "clean_turn_count": self.clean_turn_count,
            "user_message_count": self.user_message_count,
            "final_answer_count": self.final_answer_count,
            "unfinished_turn_count": self.unfinished_turn_count,
            "ignored_event_count": self.ignored_event_count,
            "canonical_source_line_count": self.canonical_source_line_count,
            "duplicate_event_count": self.duplicate_event_count,
            "unknown_event_count": self.unknown_event_count,
            "warnings_count": self.warnings_count,
            "event_type_counts": dict(sorted(self.event_type_counts.items())),
            "payload_type_counts": dict(sorted(self.payload_type_counts.items())),
        }


@dataclass
class CleanSession:
    """The small canonical representation consumed by all output renderers."""

    metadata: SessionMetadata
    turns: list[CleanTurn]
    statistics: SessionStatistics = field(default_factory=SessionStatistics)
    warnings: list[str] = field(default_factory=list)
    strict_errors: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        """Return the stable machine-readable form used by ``--format json``."""

        return {
            "format_version": FORMAT_VERSION,
            "session": {
                "session_id": self.metadata.session_id,
                "started_at": self.metadata.started_at,
                "cwd": self.metadata.cwd,
                "model": self.metadata.model,
                "source_file": self.metadata.source_file,
                "cli_version": self.metadata.cli_version,
                "model_provider": self.metadata.model_provider,
                "source_format": self.metadata.source_format,
            },
            "turns": [
                {
                    "turn_id": turn.turn_id,
                    "started_at": turn.started_at,
                    "completed_at": turn.completed_at,
                    "status": turn.status,
                    "user_messages": [
                        {
                            "text": message.text,
                            "timestamp": message.timestamp,
                            "ordinal": message.ordinal,
                            "turn_id": message.turn_id,
                            "source_line": message.source_line,
                            "message_id": message.message_id,
                        }
                        for message in turn.user_messages
                    ],
                    "final_answer": (
                        {
                            "text": turn.final_answer.text,
                            "timestamp": turn.final_answer.timestamp,
                            "ordinal": turn.final_answer.ordinal,
                            "turn_id": turn.final_answer.turn_id,
                            "source_line": turn.final_answer.source_line,
                            "source_kind": turn.final_answer.source_kind,
                            "message_id": turn.final_answer.message_id,
                        }
                        if turn.final_answer is not None
                        else None
                    ),
                }
                for turn in self.turns
            ],
            "statistics": self.statistics.as_dict(),
            "warnings": list(self.warnings),
            "strict_errors": list(self.strict_errors),
        }
