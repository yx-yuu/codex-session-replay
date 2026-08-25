"""Command-line interface for exporting a clean Codex session replay."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Sequence

from .model import CleanSession
from .parser import SessionParseError, parse_session
from .renderer import render_json, render_markdown, render_split_index


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="codex-session-replay",
        description=(
            "Mechanically extract original user messages and final answers from "
            "a Codex or Claude Code JSONL session. No LLM is used."
        ),
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    replay = subparsers.add_parser(
        "replay",
        help="export a clean replay from one Codex session JSONL file",
    )
    replay.add_argument("session", type=Path, help="input Codex session JSONL")
    replay.add_argument(
        "-o",
        "--output",
        type=Path,
        help="output file, or output directory with --split-turns",
    )
    replay.add_argument(
        "--stdout",
        action="store_true",
        help="write the rendered replay to stdout instead of a file",
    )
    replay.add_argument(
        "--strict",
        action="store_true",
        help="fail when duplicate final-answer sources disagree",
    )
    source_comments = replay.add_mutually_exclusive_group()
    source_comments.add_argument(
        "--with-source-comments",
        dest="include_source_comments",
        action="store_true",
        help="include hidden HTML source pointers for tracing and audit",
    )
    # Keep the old spelling as a quiet compatibility alias now that the
    # product default is to omit trace comments.
    source_comments.add_argument(
        "--no-source-comments",
        dest="include_source_comments",
        action="store_false",
        help=argparse.SUPPRESS,
    )
    replay.set_defaults(include_source_comments=False)
    replay.add_argument(
        "--split-turns",
        type=int,
        metavar="N",
        help="write a split Markdown bundle with at most N turns per part",
    )
    replay.add_argument(
        "--format",
        choices=("markdown", "json"),
        default="markdown",
        help="output format (default: markdown)",
    )
    replay.add_argument(
        "--source-format",
        choices=("auto", "codex", "claude"),
        default="auto",
        help="input session format (default: auto-detect)",
    )
    return parser


def _default_output_path(session_path: Path, output_format: str) -> Path:
    suffix = ".replay.md" if output_format == "markdown" else ".replay.json"
    if session_path.suffix.lower() == ".jsonl":
        return session_path.with_suffix(suffix)
    return session_path.with_name(session_path.name + suffix)


def _write_text(path: Path, text: str) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="") as handle:
        handle.write(text)
    return len(text.encode("utf-8"))


def _same_path(first: Path, second: Path) -> bool:
    try:
        return first.resolve() == second.resolve()
    except OSError:
        return first.absolute() == second.absolute()


def _render_output(
    session: CleanSession,
    output_format: str,
    include_source_comments: bool,
) -> str:
    if output_format == "json":
        return render_json(session)
    return render_markdown(
        session,
        include_source_comments=include_source_comments,
    )


def _split_bundle(
    session: CleanSession,
    output_dir: Path,
    max_turns: int,
    *,
    include_source_comments: bool,
) -> tuple[int, list[dict[str, object]]]:
    if max_turns <= 0:
        raise ValueError("--split-turns must be a positive integer")
    output_dir.mkdir(parents=True, exist_ok=True)
    parts: list[dict[str, object]] = []
    total_bytes = 0
    for start in range(0, len(session.turns), max_turns):
        selected = [
            (number, turn)
            for number, turn in enumerate(session.turns[start : start + max_turns], start=start + 1)
        ]
        part_number = len(parts) + 1
        part_name = f"part-{part_number:03d}.md"
        part_path = output_dir / part_name
        text = render_markdown(
            session,
            include_source_comments=include_source_comments,
            turns=selected,
        )
        total_bytes += _write_text(part_path, text)
        parts.append(
            {
                "path": part_name,
                "first_turn": selected[0][0],
                "last_turn": selected[-1][0],
                "turn_count": len(selected),
            }
        )

    # An empty-but-valid CleanSession is not expected, but still produce a useful bundle.
    if not parts:
        part_name = "part-001.md"
        total_bytes += _write_text(
            output_dir / part_name,
            render_markdown(
                session,
                include_source_comments=include_source_comments,
                turns=[],
            ),
        )
        parts.append({"path": part_name, "first_turn": None, "last_turn": None, "turn_count": 0})

    index_text = render_split_index(session, parts)
    total_bytes += _write_text(output_dir / "index.md", index_text)
    metadata = {
        "format_version": 1,
        "bundle_type": "codex-session-replay-split",
        "max_turns_per_part": max_turns,
        "parts": parts,
        "session": session.as_dict()["session"],
        "statistics": session.statistics.as_dict(),
        "warnings": list(session.warnings),
    }
    total_bytes += _write_text(
        output_dir / "metadata.json",
        json.dumps(metadata, ensure_ascii=False, indent=2) + "\n",
    )
    return total_bytes, parts


def _summary_lines(session: CleanSession, output_bytes: int) -> list[str]:
    statistics = session.statistics
    source_bytes = statistics.source_bytes
    reduction = (
        (source_bytes - output_bytes) / source_bytes if source_bytes else None
    )
    statistics.output_bytes = output_bytes
    statistics.reduction_ratio = reduction
    reduction_text = f"{reduction:.2%}" if reduction is not None else "unknown"
    return [
        f"source size: {source_bytes if source_bytes is not None else 'unknown'} bytes",
        f"output size: {output_bytes} bytes",
        f"reduction ratio: {reduction_text}",
        f"source line count: {statistics.source_line_count}",
        f"clean turn count: {statistics.clean_turn_count}",
        f"user message count: {statistics.user_message_count}",
        f"final answer count: {statistics.final_answer_count}",
        f"unfinished turn count: {statistics.unfinished_turn_count}",
        f"ignored event count: {statistics.ignored_event_count}",
    ]


def _print_diagnostics(session: CleanSession) -> None:
    for warning in session.warnings:
        print(f"warning: {warning}", file=sys.stderr)


def _run_replay(args: argparse.Namespace) -> int:
    if args.stdout and args.output is not None:
        print("error: --stdout cannot be combined with --output", file=sys.stderr)
        return 2
    if args.split_turns is not None and args.split_turns <= 0:
        print("error: --split-turns must be a positive integer", file=sys.stderr)
        return 2
    if args.split_turns is not None and args.stdout:
        print("error: --stdout cannot be combined with --split-turns", file=sys.stderr)
        return 2
    if args.split_turns is not None and args.format != "markdown":
        print("error: --split-turns currently supports Markdown only", file=sys.stderr)
        return 2

    try:
        session = parse_session(args.session, source_format=args.source_format)
    except SessionParseError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2

    _print_diagnostics(session)
    if args.strict and session.strict_errors:
        for error in session.strict_errors:
            print(f"error: {error}", file=sys.stderr)
        return 2

    try:
        if args.stdout:
            rendered = _render_output(
                session,
                args.format,
                args.include_source_comments,
            )
            sys.stdout.write(rendered)
            output_bytes = len(rendered.encode("utf-8"))
            destination = "stdout"
        elif args.split_turns is not None:
            output_dir = args.output or args.session.with_suffix(".replay")
            if _same_path(output_dir, args.session):
                print("error: output directory must not be the input JSONL file", file=sys.stderr)
                return 2
            output_bytes, _ = _split_bundle(
                session,
                output_dir,
                args.split_turns,
                include_source_comments=args.include_source_comments,
            )
            destination = str(output_dir)
        else:
            output_path = args.output or _default_output_path(args.session, args.format)
            if _same_path(output_path, args.session):
                print("error: output path must not overwrite the input JSONL", file=sys.stderr)
                return 2
            rendered = _render_output(
                session,
                args.format,
                args.include_source_comments,
            )
            output_bytes = _write_text(output_path, rendered)
            destination = str(output_path)
    except OSError as error:
        print(f"error: could not write output: {error}", file=sys.stderr)
        return 2
    except ValueError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2

    report_stream = sys.stderr if args.stdout else sys.stdout
    print(f"wrote: {destination}", file=report_stream)
    for line in _summary_lines(session, output_bytes):
        print(line, file=report_stream)
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    if args.command == "replay":
        return _run_replay(args)
    parser.error(f"unknown command: {args.command}")
    return 2


if __name__ == "__main__":  # pragma: no cover - exercised through the console entry point
    raise SystemExit(main())
