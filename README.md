<div align="center">


# Codex Session Replay

**Transform raw Codex & Claude Code session JSONL logs into clean, readable, searchable, and handoff-ready transcripts.**

[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB?style=flat-square&logo=python&logoColor=white)](https://www.python.org/)
[![Dependencies: Zero](https://img.shields.io/badge/Dependencies-Zero%20(Stdlib%20Only)-2EA44F?style=flat-square)](#quick-start)
[![CLI Version](https://img.shields.io/badge/CLI-v0.1.0-0969DA?style=flat-square)](#current-status)
[![Obsidian Plugin](https://img.shields.io/badge/Obsidian%20Plugin-v0.1.0-7C3AED?style=flat-square&logo=obsidian&logoColor=white)](#obsidian-plugin)
[![Deterministic](https://img.shields.io/badge/Output-Deterministic%20%7C%20No%20LLM-111827?style=flat-square)](#why-use-it)

*Local-First · Zero LLM · Zero Network · Deterministic · Markdown / JSON · Obsidian*

[Overview](#the-problem) · [Quick Start](#quick-start) · [CLI Reference](#cli-reference) · [Windows GUI](#windows-desktop-gui) · [Obsidian Plugin](#obsidian-plugin) · [Development](#development--verification)

</div>

---

**Codex Session Replay** is a local, deterministic session converter for **Codex** and **Claude Code**. It extracts authentic user messages and final answers from raw `.jsonl` session logs, producing clean views tailored for human review, long-term archiving, team handoffs, Obsidian vaults, and downstream scripting.

It never calls an LLM, never summarizes, never rewrites your content, and never leaks runtime noise into your transcript. The original JSONL and canonical JSON always preserve exact text verbatim, while Markdown serves as a clean, reading-oriented derived view with safe heading-level adjustments.

---



## The Problem

Raw `.jsonl` logs from Codex and Claude Code are designed for machines, not humans. A single session typically mixes together:

- Authentic user prompts and final assistant answers
- Reasoning traces, commentary, tool calls, and command execution logs
- Harness-injected context (environment, permissions, skills, `AGENTS`, etc.)
- Runtime metadata (compaction, tokens, world state, turn metadata)
- Multiple underlying representations of the exact same final answer

Reading raw logs just to recall *"what did I ask, and what was the final answer?"* is noisy and exhausting—and pasting raw logs into a new session wastes context and invites misinterpretation.

**Codex Session Replay** turns this into a clean, verifiable pipeline:

```text
Raw Codex / Claude Code session.jsonl
  ├── reasoning / commentary / tool calls / execution logs   (filtered)
  ├── injected context / compaction / runtime metadata       (filtered)
  └── user messages + final answers                          (extracted)
                         │
                         ▼
               Codex Session Replay
  ├── Markdown  ──▶  Reading, Archiving, Handoffs, Obsidian
  └── JSON      ──▶  Scripting, Indexing, Integrations
```

## Why Use It

| Feature                    | Value                                                        |
| :------------------------- | :----------------------------------------------------------- |
| **Verbatim Preservation**  | Exact user messages and final answers are preserved in canonical JSON and raw JSONL—no summarizing, rewriting, or "polishing". |
| **Deterministic Output**   | Identical input always yields identical output for the same version, making reviews, diffs, and testing reliable. |
| **Noise Isolation**        | Reasoning, commentary, tool calls, execution logs, and injected context never pollute the clean transcript. |
| **Traceability**           | Optional `--with-source-comments` embeds source line numbers, ordinals, `turn_id`, and final source pointers in Markdown. |
| **Structured Formats**     | Render the exact same canonical session model to clean Markdown or machine-readable JSON. |
| **Long-Session Ready**     | Streaming JSONL parsing, preserved unfinished turns, and clean splitting along turn boundaries. |
| **Local-First & Zero-Dep** | The CLI uses only the Python standard library; the Obsidian plugin runs natively inside your Vault with no Python, network, or LLM. |
| **Non-Destructive**        | The CLI refuses to overwrite input JSONL files; the Obsidian plugin auto-appends numeric suffixes (`-1`, `-2`) on filename collisions. |

---

## Output Formats

### 1. Markdown Replay (Default)

Generates `SESSION.replay.md`—ready for reading, searching, archiving, or passing into a fresh Codex / Claude Code session as historical context. Both the title and YAML front matter clearly identify whether the source is **Codex** or **Claude Code**.

```markdown
## Turn 1

### User

Original user message

### Codex

Original final answer
```

- **YAML Front Matter:** Includes session ID, start time, working directory, model, and format version.
- **Clean by Default:** Hidden HTML source-pointer comments are omitted by default; pass `--with-source-comments` when auditing or debugging.
- **Safe Heading Hierarchy:** ATX and Setext headings inside message bodies are shifted down by 3 levels (`#` → `####`, `##` → `#####`, `###` → `######`), reserving `H1`–`H3` for the replay title, turn headers, and role labels. Fenced code blocks, nested code fences inside blockquotes/lists, and indented code blocks are never altered.

> [!NOTE]
> Because Markdown supports `H1`–`H6`, original `H4`–`H6` headings are clamped to `H6` after shifting. Exact, unmodified text is always available in the canonical JSON or original JSONL.

### 2. JSON Replay

Pass `--format json` to export a stable, machine-readable schema containing:

- Session metadata and `format_version`
- Reconstructed turns with verbatim user messages and final answers
- Per-message `source_line`, `ordinal`, `turn_id`, and `source_kind`
- Completion status, statistics, warnings, and strict validation errors

### 3. Split Bundle (For Long Sessions)

Pass `--split-turns N` to split long sessions cleanly at turn boundaries without ever cutting a message or final answer in half:

```text
session.replay/
├── index.md         # Navigation index
├── part-001.md      # Up to N turns (including unfinished turns)
├── part-002.md
└── metadata.json    # Bundle metadata
```

---

## Quick Start

### Requirements

- **Python 3.10+**
- **Zero third-party Python dependencies**

### Installation

Run from the repository root:

```bash
python -m pip install .
```

Or run directly from source without installing:

```bash
python -m session_replay replay path/to/SESSION.jsonl
```

Once installed, use `codex-session-replay` (or its compatibility alias `session-replay`).

### Basic Usage

```bash
# Default export -> path/to/SESSION.replay.md
codex-session-replay replay path/to/SESSION.jsonl

# Specify a custom output file
codex-session-replay replay SESSION.jsonl -o previous-session.md

# Write to stdout (great for pipes or quick inspection)
codex-session-replay replay SESSION.jsonl --stdout

# Export machine-readable JSON
codex-session-replay replay SESSION.jsonl --format json -o SESSION.replay.json

# Split a long session into 20-turn chunks
codex-session-replay replay SESSION.jsonl --split-turns 20 -o session-replay/

# Claude Code session (auto-detected)
codex-session-replay replay "\\wsl.localhost\Ubuntu\home\<user>\.claude\projects\<project>\SESSION.jsonl"

# Claude Code session (explicitly specified)
codex-session-replay replay "\\wsl.localhost\Ubuntu\home\<user>\.claude\projects\<project>\SESSION.jsonl" --source-format claude
```

After each run, the CLI prints a concise summary of source size, output size, compression ratio, turn count, user messages, final answers, unfinished turns, and ignored events.

---

## CLI Reference

```text
codex-session-replay replay SESSION.jsonl [options]
```

| Option                                | Description                                                  |
| :------------------------------------ | :----------------------------------------------------------- |
| `-o, --output PATH`                   | Target output file path (or output directory when used with `--split-turns`). |
| `--stdout`                            | Write replay output to `stdout` and diagnostics to `stderr`. |
| `--format markdown\|json`             | Choose output format (`markdown` by default).                |
| `--split-turns N`                     | Split Markdown output into a multi-part bundle with at most `N` turns per part. |
| `--strict`                            | Exit with an error if duplicate final-answer representations in the same turn disagree. |
| `--source-format auto\|codex\|claude` | Specify the input log format (`auto` by default).            |
| `--with-source-comments`              | Embed hidden HTML source-pointer comments in Markdown for tracing and auditing. |

> [!TIP]
> Source comments are disabled by default. The legacy `--no-source-comments` flag is still accepted for backward compatibility.

### Strict Final-Answer Validation

In real sessions, a single final answer may appear across multiple events. By default, the canonical representation is selected in the following priority order (emitting a warning on text conflicts):

1. `response_item`
2. `AgentMessage` inside `event_msg`
3. `task_complete.last_agent_message`

For CI, batch processing, or auditing workflows, enable `--strict` to fail immediately on any conflict:

```bash
codex-session-replay replay SESSION.jsonl --strict
```

### Working with Claude Code Sessions

Claude Code project sessions typically live under `~/.claude/projects/` in WSL and can be accessed on Windows via UNC paths such as:

```text
\\wsl.localhost\Ubuntu\home\<user>\.claude\projects\
```

Pass any main session `.jsonl` file directly to `replay`. Both the CLI and Obsidian plugin auto-detect Codex vs. Claude Code from the opening events (use `--source-format claude` if a file starts with uncommon events). Files inside `subagents/` can also be replayed individually without being mixed into the parent session.

---

## Windows Desktop GUI

Prefer not to use the command line? Double-click `start_gui.bat` in the repository root to launch the local desktop converter. It is a native Tkinter app—no browser, no web server, and no data ever leaves your machine.

1. Select a Codex or Claude Code `.jsonl` file (Windows file dialogs support WSL UNC paths directly).
2. Keep source format on `auto`, or manually select `codex` / `claude`.
3. Choose **Markdown** or **JSON**, and optionally toggle source line-number comments.
4. Click **Convert** to preview the result and save the file.

Outputs are saved to the repository root (`SESSION.replay.md` or `SESSION.replay.json`) so your original Codex / Claude Code directories remain untouched. `start_gui.bat` prefers `pyw` / `pythonw` (Python 3.10+) to avoid leaving an extra console window open.

---

## Obsidian Plugin

A standalone, zero-Python Obsidian plugin is included in [`obsidian-plugin/`](obsidian-plugin/) for archiving Codex and Claude Code sessions directly inside your Vault.

### Workflow

1. Place a raw `.jsonl` session file inside your Obsidian Vault.
2. Open the Command Palette and run **`Codex Session Replay: Export JSONL session`** (or **`Export active JSONL session`** if the file is currently open).
3. Select the session file—the plugin generates `<name>.replay.md` and opens it automatically.

### Highlights

- Auto-detects Codex and Claude Code `.jsonl` files
- Writes to the source file's folder by default, or to a custom Vault-relative directory in settings
- Never overwrites existing replays (auto-appends `-1`, `-2`, etc.)
- Zero Python, network, external process, or LLM dependencies—works on both **Desktop and Mobile**

> [!NOTE]
> Fresh installs have source comments disabled by default. If upgrading from an older version with `includeSourceComments: true` saved, disable **Source comments** manually in the plugin settings.

### Manual Build & Install

```bash
cd obsidian-plugin
npm install
npm run build
```

Copy `main.js`, `manifest.json`, and `versions.json` into `<YourVault>/.obsidian/plugins/codex-session-replay/`, then enable **Codex Session Replay** under **Settings → Community plugins**. See [`obsidian-plugin/README.md`](obsidian-plugin/README.md) for full plugin documentation.

---

## Extraction Rules & Reliability

<details>
<summary><strong>Click to expand supported schemas, filtering rules, and parser guarantees</strong></summary>


### What Is Extracted

- Authentic user text from `UserMessage` (Codex) or `type: user` text records (Claude Code).
- One canonical final answer per turn (for Claude Code, the final assistant text with `end_turn` or `stop_sequence`, falling back to the last assistant text if no stop reason is present).

### What Is Filtered Out

- Reasoning, thinking blocks, and encrypted content
- Commentary and progress messages
- Tool calls (`tool_use`), tool outputs (`tool_result`), command execution, and file-change logs
- Harness-injected environment, permissions, skills, `AGENTS`, and `codex_internal_context`
- IDE context and meta-messages (`<ide_opened_file>`, `<ide_selection>`, `<task-notification>`, command meta-messages, sidecar runtime events)
- Token, world, turn context, compaction, and unknown runtime events

### Schema Variants Handled

- `event_msg/item_completed/UserMessage` and `event_msg/user_message`
- Sessions missing `ordinal` or lacking direct `turn_id` on user messages (relinked via adjacent response metadata)
- Aborted or incomplete turns (preserved and marked `unfinished` rather than dropped)
- Claude Code `type: user` / `type: assistant` tool turns and final-answer association

### Parser Guarantees

- Streaming line-by-line JSONL reader (never loads the entire raw event tree into memory)
- Duplicate finals in the same turn are emitted only once
- Malformed JSON reports exact line numbers
- Output paths can never overwrite the input `.jsonl` file

</details>

---

## Design Boundaries & Privacy

### What This Tool Is *Not*

Codex Session Replay is intentionally **not**:

- An LLM summarizer, rewriter, or classifier
- A reasoning / tool-execution trace viewer
- A snapshot of your current repository state
- A replacement for raw `.jsonl` logs

Every replay includes a header notice reminding readers (and future AI sessions) that it represents historical context, not the current repository state. If you need full execution evidence (commands run, tool outputs, reasoning), keep the original `.jsonl` alongside the replay.

> [!IMPORTANT]
> **Check Metadata Before Sharing:** Markdown outputs always include the local source file path and front matter (session ID, working directory, timestamp, model). Review and redact sensitive paths, project names, or IDs before sharing replays publicly.

---

## Troubleshooting Schema Changes

If Codex or Claude Code changes its `.jsonl` schema, run the privacy-safe schema inspector first:

```bash
python tools/inspect_session.py SESSION.jsonl
```

This tool prints only event structures, type counts, and field names (including `message.role`, `message.type`, and `message.content.type` for Claude Code)—never user prompts or assistant answers—making it safe to share in bug reports. Verified schema details are documented in [`docs/schema-notes.md`](docs/schema-notes.md).

---

## Development & Verification

<details>
<summary><strong>Repository structure & test commands</strong></summary>


### Project Layout

```text
session_replay/
├── cli.py            # CLI arguments, output paths, and diagnostics
├── parser.py         # Streaming Codex JSONL parser & turn correlation
├── claude_parser.py  # Claude Code JSONL parser & turn correlation
├── model.py          # Canonical session model
└── renderer.py       # Markdown & JSON renderers

obsidian-plugin/
├── src/parser.ts
├── src/renderer.ts
└── src/main.ts

tools/inspect_session.py
tests/
docs/schema-notes.md
```

### Running Tests

**Python CLI & Core (stdlib only):**

```bash
python -m unittest discover -s tests -v
```

**Obsidian Plugin:**

```bash
cd obsidian-plugin
npm install
npm test
npm run build
```

Test coverage includes duplicate finals, harness injection, unknown events, compaction, unfinished turns, multi-message turns, malformed JSON, source conflicts, verbatim preservation, nested code fences, ATX/Setext heading shifts, trace comments, split-turn boundaries, and Claude Code filtering.

**Local Real-Session Regression (Redacted Fixtures):**
No personal or raw session logs are committed to this repository. To run local cross-validation against your own redacted fixtures:

```powershell
$env:CODEX_SESSION_REPLAY_FIXTURE = "C:\path\to\redacted-session.jsonl"
$env:CODEX_SESSION_REPLAY_CANONICAL = "C:\path\to\redacted-session.replay.json"
npm test
```

</details>

---

## Current Status

| Component                 | Details                                                      |
| :------------------------ | :----------------------------------------------------------- |
| **CLI Version**           | `0.1.0`                                                      |
| **Obsidian Plugin**       | `0.1.0`                                                      |
| **Python Support**        | `3.10+` (Standard Library Only)                              |
| **Output Format Version** | `1`                                                          |
| **Supported Sources**     | Codex, Claude Code                                           |
| **Distribution**          | Source install (`pip install .`); manual local build for Obsidian plugin |

Encountered a new Codex or Claude Code session schema, or want to integrate replay into your archiving workflow? Feel free to open an issue with reproducible steps and redacted schema output.
