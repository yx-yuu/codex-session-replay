import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSession } from "./parser";
import { renderMarkdown } from "./renderer";

const realSessionPath = process.env.CODEX_SESSION_REPLAY_FIXTURE
  ? resolve(process.env.CODEX_SESSION_REPLAY_FIXTURE)
  : "";
const pythonCanonicalPath = process.env.CODEX_SESSION_REPLAY_CANONICAL
  ? resolve(process.env.CODEX_SESSION_REPLAY_CANONICAL)
  : "";

describe("real Codex session validation", () => {
  it.skipIf(realSessionPath.length === 0 || !existsSync(realSessionPath))(
    "extracts an optional real session fixture without noise",
    () => {
    const raw = readFileSync(realSessionPath, "utf8");
    const session = parseSession(raw, "real-session.jsonl");
    const markdown = renderMarkdown(session);

    expect(session.turns).toHaveLength(30);
    expect(session.statistics.userMessageCount).toBe(30);
    expect(session.statistics.finalAnswerCount).toBe(30);
    expect(session.statistics.unfinishedTurnCount).toBe(0);
    expect(session.warnings).toEqual([]);
    expect(session.strictErrors).toEqual([]);
    expect(markdown.match(/^### User$/gm)).toHaveLength(30);
    expect(markdown.match(/^### Codex$/gm)).toHaveLength(30);
    expect(markdown).not.toContain("<environment_context>");
    expect(markdown).not.toContain("<skills_instructions>");
    expect(markdown).not.toContain("replacement_history");

    if (pythonCanonicalPath.length > 0 && existsSync(pythonCanonicalPath)) {
      const pythonCanonical = JSON.parse(readFileSync(pythonCanonicalPath, "utf8")) as {
        turns: Array<{
          user_messages: Array<{ text: string }>;
          final_answer: { text: string } | null;
        }>;
      };
      expect(
        session.turns.map((turn) => ({
          users: turn.userMessages.map((message) => message.text),
          final: turn.finalAnswer?.text ?? null,
        })),
      ).toEqual(
        pythonCanonical.turns.map((turn) => ({
          users: turn.user_messages.map((message) => message.text),
          final: turn.final_answer?.text ?? null,
        })),
      );
    }
    },
  );
});
