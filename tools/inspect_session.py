#!/usr/bin/env python3
"""Read-only structural inspection of a Codex JSONL session.

This intentionally reports schema shape and counts, not message bodies.  It is
useful when a future Codex JSONL schema changes before the extractor rules are
updated.
"""

from __future__ import annotations

import argparse
import json
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any


def _count(counter: Counter[str], value: Any) -> None:
    counter["<missing>" if value is None else str(value)] += 1


def inspect(path: Path) -> dict[str, Any]:
    top_level = Counter()
    payload_types = Counter()
    payload_roles = Counter()
    payload_phases = Counter()
    item_types = Counter()
    item_phases = Counter()
    event_msg_payload_types = Counter()
    response_item_payload_types = Counter()
    message_roles = Counter()
    message_types = Counter()
    message_content_types = Counter()
    turn_ids = Counter()
    timestamps = 0
    ordinals: list[int] = []
    line_count = 0
    malformed: list[dict[str, Any]] = []
    session_meta: dict[str, Any] | None = None
    top_keys: defaultdict[str, Counter[str]] = defaultdict(Counter)

    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        for line_number, line in enumerate(handle, 1):
            line_count = line_number
            try:
                event = json.loads(line)
            except json.JSONDecodeError as error:
                malformed.append({"line": line_number, "error": error.msg})
                continue
            if not isinstance(event, dict):
                _count(top_level, "<non-object>")
                continue

            event_type = event.get("type")
            _count(top_level, event_type)
            for key in event:
                top_keys[str(event_type)][key] += 1
            if isinstance(event.get("timestamp"), str):
                timestamps += 1
            if isinstance(event.get("ordinal"), int):
                ordinals.append(event["ordinal"])

            payload = event.get("payload")
            if not isinstance(payload, dict):
                message = event.get("message")
                if isinstance(message, dict):
                    _count(message_roles, message.get("role"))
                    _count(message_types, message.get("type"))
                    content = message.get("content")
                    content_parts = content if isinstance(content, list) else [content]
                    for part in content_parts:
                        if isinstance(part, dict):
                            _count(message_content_types, part.get("type"))
                        elif isinstance(part, str):
                            _count(message_content_types, "<string>")
                continue
            _count(payload_types, payload.get("type"))
            _count(payload_roles, payload.get("role"))
            _count(payload_phases, payload.get("phase"))
            _count(turn_ids, payload.get("turn_id", event.get("turn_id")))

            if event_type == "session_meta" and session_meta is None:
                session_meta = {
                    "line": line_number,
                    "payload_keys": sorted(payload),
                    "session_id": payload.get("session_id") or payload.get("id"),
                    "timestamp": payload.get("timestamp") or event.get("timestamp"),
                    "cwd": payload.get("cwd"),
                    "model": payload.get("model") or payload.get("model_provider"),
                }
            if event_type == "event_msg":
                _count(event_msg_payload_types, payload.get("type"))
                item = payload.get("item")
                if isinstance(item, dict):
                    _count(item_types, item.get("type"))
                    _count(item_phases, item.get("phase"))
            if event_type == "response_item":
                _count(response_item_payload_types, payload.get("type"))

            message = event.get("message")
            if isinstance(message, dict):
                _count(message_roles, message.get("role"))
                _count(message_types, message.get("type"))
                content = message.get("content")
                content_parts = content if isinstance(content, list) else [content]
                for part in content_parts:
                    if isinstance(part, dict):
                        _count(message_content_types, part.get("type"))
                    elif isinstance(part, str):
                        _count(message_content_types, "<string>")

    return {
        "file": str(path),
        "file_bytes": path.stat().st_size,
        "json_lines": line_count,
        "malformed_count": len(malformed),
        "malformed_samples": malformed[:5],
        "top_level_type": dict(top_level),
        "payload.type": dict(payload_types),
        "payload.role": dict(payload_roles),
        "payload.phase": dict(payload_phases),
        "event_msg.payload.type": dict(event_msg_payload_types),
        "event_msg.item.type": dict(item_types),
        "event_msg.item.phase": dict(item_phases),
        "response_item.payload.type": dict(response_item_payload_types),
        "message.role": dict(message_roles),
        "message.type": dict(message_types),
        "message.content.type": dict(message_content_types),
        "turn_id": {
            "distinct": len(turn_ids) - (1 if "<missing>" in turn_ids else 0),
            "missing_count": turn_ids.get("<missing>", 0),
        },
        "timestamp_count": timestamps,
        "ordinal": {
            "count": len(ordinals),
            "min": min(ordinals) if ordinals else None,
            "max": max(ordinals) if ordinals else None,
            "monotonic_non_decreasing": all(
                first <= second for first, second in zip(ordinals, ordinals[1:])
            ),
        },
        "session_meta": session_meta,
        "top_level_keys": {key: dict(value) for key, value in top_keys.items()},
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session", type=Path)
    args = parser.parse_args()
    try:
        result = inspect(args.session)
    except (OSError, json.JSONDecodeError) as error:
        parser.error(str(error))
        return 2
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
