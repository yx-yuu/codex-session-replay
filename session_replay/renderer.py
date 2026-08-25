"""Pure renderers for the canonical clean-session model."""

from __future__ import annotations

import json
import re
from collections.abc import Sequence
from typing import Any

from .model import CleanSession, CleanTurn, FORMAT_VERSION


INTRODUCTION = (
    "> This is a mechanically filtered transcript of a previous Codex session.\n"
    "> User messages and Codex final answers are preserved as content from the original session.\n"
    "> Markdown headings inside messages are shifted to keep the replay outline readable.\n"
    "> Intermediate reasoning, commentary, tool calls and execution logs were removed.\n"
    "> No LLM summarization was used.\n"
    "> Treat this as historical context, not the current repository state."
)

CLAUDE_INTRODUCTION = (
    "> This is a mechanically filtered transcript of a previous Claude Code session.\n"
    "> User messages and Claude final answers are preserved as content from the original session.\n"
    "> Markdown headings inside messages are shifted to keep the replay outline readable.\n"
    "> Thinking, tool calls, tool results and execution logs were removed.\n"
    "> No LLM summarization was used.\n"
    "> Treat this as historical context, not the current repository state."
)


def _replay_title(session: CleanSession) -> str:
    return (
        "Claude Code Session Replay"
        if session.metadata.source_format == "claude"
        else "Codex Session Replay"
    )


def _introduction(session: CleanSession) -> str:
    return CLAUDE_INTRODUCTION if session.metadata.source_format == "claude" else INTRODUCTION


def _assistant_label(session: CleanSession) -> str:
    return "Claude" if session.metadata.source_format == "claude" else "Codex"


_FENCE_RE = re.compile(r"^( {0,3})([`~]{3,})(.*)$")
_ATX_HEADING_RE = re.compile(r"^( {0,3})(#{1,6})([ \t].*)?$")
_BLOCKQUOTE_PREFIX_RE = re.compile(r"^( {0,3}>[ \t]?)(.*)$")
_LIST_PREFIX_RE = re.compile(
    r"^( {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)(.*)$"
)
_SETEXT_RE = re.compile(r"^( {0,3})(=+|-+)[ \t]*$")
_THEMATIC_BREAK_RE = re.compile(
    r"^(?:\*[ \t]*){3,}$|^(?:-[ \t]*){3,}$|^(?:_[ \t]*){3,}$"
)


def _split_line_ending(line: str) -> tuple[str, str]:
    if line.endswith("\r\n"):
        return line[:-2], "\r\n"
    if line.endswith("\n") or line.endswith("\r"):
        return line[:-1], line[-1]
    return line, ""


def _strip_container_prefix(text: str) -> str:
    """Remove common blockquote/list containers for structural inspection."""

    remainder = text
    while True:
        blockquote = _BLOCKQUOTE_PREFIX_RE.match(remainder)
        if blockquote is not None:
            remainder = blockquote.group(2)
            continue
        list_item = _LIST_PREFIX_RE.match(remainder)
        if list_item is not None:
            remainder = list_item.group(2)
            continue
        return remainder


def _container_prefix(text: str) -> tuple[str, str]:
    remainder = _strip_container_prefix(text)
    return text[: len(text) - len(remainder)], remainder


def _fence_match(text: str) -> re.Match[str] | None:
    return _FENCE_RE.match(_strip_container_prefix(text))


def _fence_is_closed(text: str, fence_char: str, fence_length: int) -> bool:
    candidate = _strip_container_prefix(text)
    pattern = rf"^ {{0,3}}{re.escape(fence_char)}{{{fence_length},}}[ \t]*$"
    return re.fullmatch(pattern, candidate) is not None


def _atx_heading_parts(text: str) -> tuple[str, str, str] | None:
    match = _ATX_HEADING_RE.match(text)
    if match is not None:
        return match.group(1), match.group(2), match.group(3) or ""

    prefix, remainder = _container_prefix(text)
    if not prefix:
        return None
    nested = _ATX_HEADING_RE.match(remainder)
    if nested is None:
        return None
    return prefix + nested.group(1), nested.group(2), nested.group(3) or ""


def _setext_level(text: str) -> int | None:
    _, remainder = _container_prefix(text)
    match = _SETEXT_RE.fullmatch(remainder)
    if match is None:
        return None
    return 1 if match.group(2)[0] == "=" else 2


def _is_thematic_break(text: str) -> bool:
    return _THEMATIC_BREAK_RE.fullmatch(_strip_container_prefix(text)) is not None


def _rebase_atx_heading(
    parts: tuple[str, str, str],
    ending: str,
    *,
    level_offset: int,
) -> str:
    prefix, markers, rest = parts
    level = min(6, len(markers) + level_offset)
    return f"{prefix}{'#' * level}{rest}{ending}"


def _rebase_setext_heading(
    text: str,
    level: int,
    ending: str,
    *,
    level_offset: int,
) -> str:
    prefix, remainder = _container_prefix(text)
    remainder = re.sub(r"^ {0,3}", "", remainder)
    rebased_level = min(6, level + level_offset)
    return f"{prefix}{'#' * rebased_level} {remainder}{ending}"


def rebase_markdown_headings(text: str, *, level_offset: int = 3) -> str:
    """Shift message headings below the replay envelope.

    ATX and Setext headings outside fenced or indented code blocks are adjusted.
    Common blockquote and list containers are recognized for fence detection.
    The message text stored in the canonical model and JSON output is not
    changed; this is a Markdown presentation transform.
    """

    if not text:
        return text

    rendered: list[str] = []
    fence_char: str | None = None
    fence_length = 0
    previous_content: str | None = None
    previous_ending = ""
    previous_kind: str | None = None
    previous_rendered_index = -1

    def remember(line: str, content: str, ending: str, kind: str) -> None:
        nonlocal previous_content, previous_ending
        nonlocal previous_kind, previous_rendered_index
        rendered.append(line)
        previous_content = content
        previous_ending = ending
        previous_kind = kind
        previous_rendered_index = len(rendered) - 1

    for line in text.splitlines(keepends=True):
        content, ending = _split_line_ending(line)

        if fence_char is not None:
            remember(line, content, ending, "fence")
            if _fence_is_closed(content, fence_char, fence_length):
                fence_char = None
                fence_length = 0
            continue

        fence_match = _fence_match(content)
        if fence_match is not None:
            marker = fence_match.group(2)
            info = fence_match.group(3)
            if not (marker[0] == "`" and "`" in info):
                fence_char = marker[0]
                fence_length = len(marker)
            remember(line, content, ending, "fence")
            continue

        # Four-space and tab-indented lines are code in ordinary Markdown.
        if content.startswith("    ") or content.startswith("\t"):
            remember(line, content, ending, "code")
            continue

        setext_level = _setext_level(content)
        if (
            setext_level is not None
            and previous_kind == "text"
            and previous_content is not None
            and previous_rendered_index >= 0
        ):
            previous_prefix, previous_remainder = _container_prefix(previous_content)
            current_prefix, _ = _container_prefix(content)
            if (
                previous_prefix == current_prefix
                and previous_remainder.strip()
                and _atx_heading_parts(previous_content) is None
            ):
                rendered[previous_rendered_index] = _rebase_setext_heading(
                    previous_content,
                    setext_level,
                    previous_ending,
                    level_offset=level_offset,
                )
                previous_content = None
                previous_ending = ""
                previous_kind = "heading"
                continue

        heading_parts = _atx_heading_parts(content)
        if heading_parts is not None:
            remember(
                _rebase_atx_heading(
                    heading_parts,
                    ending,
                    level_offset=level_offset,
                ),
                content,
                ending,
                "heading",
            )
            continue

        if _is_thematic_break(content):
            remember(line, content, ending, "thematic_break")
        elif content.strip() == "":
            remember(line, content, ending, "blank")
        else:
            remember(line, content, ending, "text")

    return "".join(rendered)


def _yaml_value(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    return json.dumps(str(value), ensure_ascii=False)


def render_front_matter(session: CleanSession) -> str:
    """Render deterministic YAML metadata without a conversion timestamp."""

    metadata = session.metadata
    document_type = (
        "claude-code-session-replay"
        if metadata.source_format == "claude"
        else "codex-session-replay"
    )
    lines = [
        "---",
        f"type: {document_type}",
        f"format_version: {FORMAT_VERSION}",
        f"source_format: {_yaml_value(metadata.source_format)}",
        f"session_id: {_yaml_value(metadata.session_id)}",
        f"source: {_yaml_value(metadata.source_file)}",
        f"source_session_started_at: {_yaml_value(metadata.started_at)}",
        f"source_cwd: {_yaml_value(metadata.cwd)}",
        f"model: {_yaml_value(metadata.model)}",
        "---",
    ]
    return "\n".join(lines)


def _source_comment(
    *,
    source_line: int,
    ordinal: int | None,
    source_kind: str | None = None,
) -> str:
    fields = [f"source_line: {source_line}"]
    if ordinal is not None:
        fields.append(f"ordinal: {ordinal}")
    if source_kind is not None:
        fields.append(f"source_kind: {source_kind}")
    return "<!-- " + " ".join(fields) + " -->"


def _turn_comment(turn: CleanTurn) -> str | None:
    if turn.turn_id is None:
        return None
    return f"<!-- turn_id: {turn.turn_id} -->"


def render_turn(
    turn: CleanTurn,
    number: int,
    *,
    include_source_comments: bool = False,
    assistant_label: str = "Codex",
) -> str:
    """Render one turn with trace metadata optional and headings rebased."""

    chunks = [f"## Turn {number}"]
    if include_source_comments:
        turn_comment = _turn_comment(turn)
        if turn_comment is not None:
            chunks.append(turn_comment)

    for message in turn.user_messages:
        chunks.append("### User")
        if include_source_comments:
            chunks.append(
                _source_comment(
                    source_line=message.source_line,
                    ordinal=message.ordinal,
                )
            )
        chunks.append(rebase_markdown_headings(message.text))

    if turn.final_answer is not None:
        chunks.append(f"### {assistant_label}")
        if include_source_comments:
            chunks.append(
                _source_comment(
                    source_line=turn.final_answer.source_line,
                    ordinal=turn.final_answer.ordinal,
                    source_kind=turn.final_answer.source_kind,
                )
            )
        chunks.append(rebase_markdown_headings(turn.final_answer.text))
    else:
        chunks.append("> Status: unfinished — no final answer recorded.")

    return "\n\n".join(chunks)


def render_markdown(
    session: CleanSession,
    *,
    include_source_comments: bool = False,
    turns: Sequence[tuple[int, CleanTurn]] | None = None,
    include_front_matter: bool = True,
) -> str:
    """Render a readable replay while preserving exact text in the model/JSON."""

    selected_turns = (
        list(turns)
        if turns is not None
        else list(enumerate(session.turns, start=1))
    )
    prefix_chunks: list[str] = []
    if include_front_matter:
        prefix_chunks.append(render_front_matter(session))
    prefix_chunks.extend([f"# {_replay_title(session)}", _introduction(session)])
    prefix = "\n\n".join(prefix_chunks)
    rendered_turns = [
        render_turn(
            turn,
            number,
            include_source_comments=include_source_comments,
            assistant_label=_assistant_label(session),
        )
        for number, turn in selected_turns
    ]
    if not rendered_turns:
        return prefix + "\n"
    return prefix + "\n\n" + "\n\n---\n\n".join(rendered_turns) + "\n"


def render_json(session: CleanSession) -> str:
    """Render the canonical model as stable, UTF-8 JSON."""

    return json.dumps(
        session.as_dict(), ensure_ascii=False, indent=2
    ) + "\n"


def render_split_index(
    session: CleanSession,
    parts: Sequence[dict[str, Any]],
) -> str:
    """Render the lightweight index for a turn-boundary split bundle."""

    lines = [
        render_front_matter(session),
        f"# {_replay_title(session)}",
        _introduction(session),
        "## Parts",
    ]
    for part in parts:
        lines.append(
            f"- [{part['path']}]({part['path']}) — turns "
            f"{part['first_turn']}–{part['last_turn']}"
        )
    stats = session.statistics.as_dict()
    lines.extend(
        [
            "",
            "## Statistics",
            f"- Source lines: {stats['source_line_count']}",
            f"- Clean turns: {stats['clean_turn_count']}",
            f"- User messages: {stats['user_message_count']}",
            f"- Final answers: {stats['final_answer_count']}",
            f"- Unfinished turns: {stats['unfinished_turn_count']}",
            f"- Ignored events: {stats['ignored_event_count']}",
        ]
    )
    return "\n".join(lines) + "\n"
