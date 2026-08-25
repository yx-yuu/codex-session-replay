import { CleanSession, CleanTurn, FORMAT_VERSION } from "./model";

export const INTRODUCTION =
  "> This is a mechanically filtered transcript of a previous Codex session.\n" +
  "> User messages and Codex final answers are preserved as content from the original session.\n" +
  "> Markdown headings inside messages are shifted to keep the replay outline readable.\n" +
  "> Intermediate reasoning, commentary, tool calls and execution logs were removed.\n" +
  "> No LLM summarization was used.\n" +
  "> Treat this as historical context, not the current repository state.";

export const CLAUDE_INTRODUCTION =
  "> This is a mechanically filtered transcript of a previous Claude Code session.\n" +
  "> User messages and Claude final answers are preserved as content from the original session.\n" +
  "> Markdown headings inside messages are shifted to keep the replay outline readable.\n" +
  "> Thinking, tool calls, tool results and execution logs were removed.\n" +
  "> No LLM summarization was used.\n" +
  "> Treat this as historical context, not the current repository state.";

function replayTitle(session: CleanSession): string {
  return session.metadata.sourceFormat === "claude"
    ? "Claude Code Session Replay"
    : "Codex Session Replay";
}

function introduction(session: CleanSession): string {
  return session.metadata.sourceFormat === "claude" ? CLAUDE_INTRODUCTION : INTRODUCTION;
}

const FENCE_RE = /^( {0,3})([`~]{3,})(.*)$/;
const ATX_HEADING_RE = /^( {0,3})(#{1,6})([ \t].*)?$/;
const BLOCKQUOTE_PREFIX_RE = /^( {0,3}>[ \t]?)(.*)$/;
const LIST_PREFIX_RE = /^( {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)(.*)$/;
const SETEXT_RE = /^( {0,3})(=+|-+)[ \t]*$/;
const THEMATIC_BREAK_RE =
  /^(?:\*[ \t]*){3,}$|^(?:-[ \t]*){3,}$|^(?:_[ \t]*){3,}$/;

function splitLineEnding(line: string): { content: string; ending: string } {
  if (line.endsWith("\r\n")) {
    return { content: line.slice(0, -2), ending: "\r\n" };
  }
  if (line.endsWith("\n") || line.endsWith("\r")) {
    return { content: line.slice(0, -1), ending: line.slice(-1) };
  }
  return { content: line, ending: "" };
}

function splitLinesKeepingEndings(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") {
      lines.push(text.slice(start, index + 1));
      start = index + 1;
    } else if (text[index] === "\r") {
      const end = text[index + 1] === "\n" ? index + 2 : index + 1;
      lines.push(text.slice(start, end));
      start = end;
      if (end === index + 2) {
        index += 1;
      }
    }
  }
  if (start < text.length) {
    lines.push(text.slice(start));
  }
  return lines;
}

function stripContainerPrefix(text: string): string {
  let remainder = text;
  while (true) {
    const blockquote = BLOCKQUOTE_PREFIX_RE.exec(remainder);
    if (blockquote !== null) {
      remainder = blockquote[2];
      continue;
    }
    const listItem = LIST_PREFIX_RE.exec(remainder);
    if (listItem !== null) {
      remainder = listItem[2];
      continue;
    }
    return remainder;
  }
}

function containerPrefix(text: string): { prefix: string; remainder: string } {
  const remainder = stripContainerPrefix(text);
  return {
    prefix: text.slice(0, text.length - remainder.length),
    remainder,
  };
}

function fenceMatch(text: string): RegExpExecArray | null {
  return FENCE_RE.exec(stripContainerPrefix(text));
}

function fenceIsClosed(text: string, fenceChar: string, fenceLength: number): boolean {
  const candidate = stripContainerPrefix(text);
  const pattern = new RegExp(
    "^ {0,3}" + fenceChar + "{" + fenceLength + ",}[ \t]*$",
  );
  return pattern.test(candidate);
}

function atxHeadingParts(
  text: string,
): { prefix: string; markers: string; rest: string } | null {
  const match = ATX_HEADING_RE.exec(text);
  if (match !== null) {
    return {
      prefix: match[1],
      markers: match[2],
      rest: match[3] ?? "",
    };
  }

  const split = containerPrefix(text);
  if (split.prefix.length === 0) {
    return null;
  }
  const nested = ATX_HEADING_RE.exec(split.remainder);
  if (nested === null) {
    return null;
  }
  return {
    prefix: split.prefix + nested[1],
    markers: nested[2],
    rest: nested[3] ?? "",
  };
}

function setextLevel(text: string): number | null {
  const remainder = containerPrefix(text).remainder;
  const match = SETEXT_RE.exec(remainder);
  if (match === null) {
    return null;
  }
  return match[2][0] === "=" ? 1 : 2;
}

function isThematicBreak(text: string): boolean {
  return THEMATIC_BREAK_RE.test(stripContainerPrefix(text));
}

function rebaseAtxHeading(
  parts: { prefix: string; markers: string; rest: string },
  ending: string,
  levelOffset: number,
): string {
  const level = Math.min(6, parts.markers.length + levelOffset);
  return parts.prefix + "#".repeat(level) + parts.rest + ending;
}

function rebaseSetextHeading(
  text: string,
  level: number,
  ending: string,
  levelOffset: number,
): string {
  const split = containerPrefix(text);
  const remainder = split.remainder.replace(/^ {0,3}/, "");
  const rebasedLevel = Math.min(6, level + levelOffset);
  return split.prefix + "#".repeat(rebasedLevel) + " " + remainder + ending;
}

export function rebaseMarkdownHeadings(text: string, levelOffset = 3): string {
  let fenceChar: string | null = null;
  let fenceLength = 0;
  const rendered: string[] = [];
  let previousContent: string | null = null;
  let previousEnding = "";
  let previousKind: string | null = null;
  let previousRenderedIndex = -1;

  const remember = (
    line: string,
    content: string,
    ending: string,
    kind: string,
  ): void => {
    rendered.push(line);
    previousContent = content;
    previousEnding = ending;
    previousKind = kind;
    previousRenderedIndex = rendered.length - 1;
  };

  for (const line of splitLinesKeepingEndings(text)) {
    const { content, ending } = splitLineEnding(line);

    if (fenceChar !== null) {
      remember(line, content, ending, "fence");
      if (fenceIsClosed(content, fenceChar, fenceLength)) {
        fenceChar = null;
        fenceLength = 0;
      }
      continue;
    }

    const fenceOpening = fenceMatch(content);
    if (fenceOpening !== null) {
      const marker = fenceOpening[2];
      const info = fenceOpening[3];
      const opensFence = !(marker[0] === "`" && info.includes("`"));
      if (opensFence) {
        fenceChar = marker[0];
        fenceLength = marker.length;
      }
      remember(line, content, ending, opensFence ? "fence" : "text");
      continue;
    }

    // Four-space and tab-indented lines are code in ordinary Markdown.
    if (content.startsWith("    ") || content.startsWith("\t")) {
      remember(line, content, ending, "code");
      continue;
    }

    const currentSetextLevel = setextLevel(content);
    if (
      currentSetextLevel !== null &&
      previousKind === "text" &&
      previousContent !== null &&
      previousRenderedIndex >= 0
    ) {
      const previousSplit = containerPrefix(previousContent);
      const currentSplit = containerPrefix(content);
      if (
        previousSplit.prefix === currentSplit.prefix &&
        previousSplit.remainder.trim().length > 0 &&
        atxHeadingParts(previousContent) === null
      ) {
        rendered[previousRenderedIndex] = rebaseSetextHeading(
          previousContent,
          currentSetextLevel,
          previousEnding,
          levelOffset,
        );
        previousContent = null;
        previousEnding = "";
        previousKind = "heading";
        continue;
      }
    }

    const headingParts = atxHeadingParts(content);
    if (headingParts !== null) {
      remember(
        rebaseAtxHeading(headingParts, ending, levelOffset),
        content,
        ending,
        "heading",
      );
      continue;
    }

    if (isThematicBreak(content)) {
      remember(line, content, ending, "thematic_break");
    } else if (content.trim().length === 0) {
      remember(line, content, ending, "blank");
    } else {
      remember(line, content, ending, "text");
    }
  }

  return rendered.join("");
}

function yamlValue(value: string | number | null): string {
  if (value === null) {
    return "null";
  }
  return typeof value === "number" ? String(value) : JSON.stringify(value);
}

function sourceComment(
  sourceLine: number,
  ordinal: number | null,
  sourceKind?: string,
): string {
  const fields = ["source_line: " + sourceLine];
  if (ordinal !== null) {
    fields.push("ordinal: " + ordinal);
  }
  if (sourceKind !== undefined) {
    fields.push("source_kind: " + sourceKind);
  }
  return `<!-- ${fields.join(" ")} -->`;
}

export function renderFrontMatter(session: CleanSession): string {
  const metadata = session.metadata;
  const documentType =
    metadata.sourceFormat === "claude"
      ? "claude-code-session-replay"
      : "codex-session-replay";
  return [
    "---",
    `type: ${documentType}`,
    `format_version: ${FORMAT_VERSION}`,
    `source_format: ${yamlValue(metadata.sourceFormat)}`,
    `session_id: ${yamlValue(metadata.sessionId)}`,
    `source: ${yamlValue(metadata.sourceFile)}`,
    `source_session_started_at: ${yamlValue(metadata.startedAt)}`,
    `source_cwd: ${yamlValue(metadata.cwd)}`,
    `model: ${yamlValue(metadata.model)}`,
    "---",
  ].join("\n");
}

export function renderTurn(
  turn: CleanTurn,
  number: number,
  includeSourceComments = false,
  assistantLabel = "Codex",
): string {
  const chunks: string[] = [`## Turn ${number}`];
  if (includeSourceComments && turn.turnId !== null) {
    chunks.push(`<!-- turn_id: ${turn.turnId} -->`);
  }

  for (const message of turn.userMessages) {
    chunks.push("### User");
    if (includeSourceComments) {
      chunks.push(sourceComment(message.sourceLine, message.ordinal));
    }
    chunks.push(rebaseMarkdownHeadings(message.text));
  }

  if (turn.finalAnswer !== null) {
    chunks.push(`### ${assistantLabel}`);
    if (includeSourceComments) {
      chunks.push(
        sourceComment(
          turn.finalAnswer.sourceLine,
          turn.finalAnswer.ordinal,
          turn.finalAnswer.sourceKind,
        ),
      );
    }
    chunks.push(rebaseMarkdownHeadings(turn.finalAnswer.text));
  } else {
    chunks.push("> Status: unfinished — no final answer recorded.");
  }

  return chunks.join("\n\n");
}

export function renderMarkdown(
  session: CleanSession,
  includeSourceComments = false,
  selectedTurns?: Array<{ number: number; turn: CleanTurn }>,
): string {
  const turns =
    selectedTurns ?? session.turns.map((turn, index) => ({ number: index + 1, turn }));
  const prefix = [
    renderFrontMatter(session),
    `# ${replayTitle(session)}`,
    introduction(session),
  ].join("\n\n");
  if (turns.length === 0) {
    return `${prefix}\n`;
  }
  return `${prefix}\n\n${turns
    .map(({ number, turn }) =>
      renderTurn(
        turn,
        number,
        includeSourceComments,
        session.metadata.sourceFormat === "claude" ? "Claude" : "Codex",
      ),
    )
    .join("\n\n---\n\n")}\n`;
}

export function renderJson(session: CleanSession): string {
  return `${JSON.stringify(
    {
      format_version: FORMAT_VERSION,
      session: {
        session_id: session.metadata.sessionId,
        started_at: session.metadata.startedAt,
        cwd: session.metadata.cwd,
        model: session.metadata.model,
        source_file: session.metadata.sourceFile,
        cli_version: session.metadata.cliVersion,
        model_provider: session.metadata.modelProvider,
        source_format: session.metadata.sourceFormat,
      },
      turns: session.turns.map((turn) => ({
        turn_id: turn.turnId,
        started_at: turn.startedAt,
        completed_at: turn.completedAt,
        status: turn.status,
        user_messages: turn.userMessages.map((message) => ({
          text: message.text,
          timestamp: message.timestamp,
          ordinal: message.ordinal,
          turn_id: message.turnId,
          source_line: message.sourceLine,
          message_id: message.messageId,
        })),
        final_answer:
          turn.finalAnswer === null
            ? null
            : {
                text: turn.finalAnswer.text,
                timestamp: turn.finalAnswer.timestamp,
                ordinal: turn.finalAnswer.ordinal,
                turn_id: turn.finalAnswer.turnId,
                source_line: turn.finalAnswer.sourceLine,
                source_kind: turn.finalAnswer.sourceKind,
                message_id: turn.finalAnswer.messageId,
              },
      })),
      statistics: session.statistics,
      warnings: session.warnings,
      strict_errors: session.strictErrors,
    },
    null,
    2,
  )}\n`;
}
