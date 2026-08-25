import { describe, expect, it } from "vitest";
import { EmptySessionError, MalformedJSONError, parseSession } from "./parser";
import { renderMarkdown } from "./renderer";

class Events {
  ordinal = 0;
  events: Record<string, unknown>[] = [];

  add(type: unknown, payload?: Record<string, unknown>): void {
    this.events.push({
      timestamp: `2026-08-13T00:00:${String(this.ordinal).padStart(2, "0")}Z`,
      ordinal: this.ordinal,
      type,
      ...(payload === undefined ? {} : { payload }),
    });
    this.ordinal += 1;
  }

  meta(): void {
    this.add("session_meta", {
      session_id: "test-session",
      timestamp: "2026-08-13T00:00:00Z",
      cwd: "/tmp/project",
      model_provider: "test-provider",
    });
  }

  taskStarted(turnId: string): void {
    this.add("event_msg", { type: "task_started", turn_id: turnId });
  }

  user(turnId: string, text: string, id: string): void {
    this.add("event_msg", {
      type: "item_completed",
      turn_id: turnId,
      item: {
        type: "UserMessage",
        id,
        content: [{ type: "text", text }],
      },
    });
  }

  agent(turnId: string, text: string, id: string, phase = "final_answer"): void {
    this.add("event_msg", {
      type: "item_completed",
      turn_id: turnId,
      item: {
        type: "AgentMessage",
        id,
        phase,
        content: [{ type: "Text", text }],
      },
    });
  }

  response(text: string, id: string, phase = "final_answer", role = "assistant"): void {
    this.add("response_item", {
      type: "message",
      id,
      role,
      phase,
      content: [{ type: "output_text", text }],
    });
  }

  complete(turnId: string, text: string): void {
    this.add("event_msg", {
      type: "task_complete",
      turn_id: turnId,
      last_agent_message: text,
    });
  }

  text(): string {
    return `${this.events.map((event) => JSON.stringify(event)).join("\n")}\n`;
  }
}

function completeTurn(events: Events, turnId: string, user: string, answer: string): void {
  events.taskStarted(turnId);
  events.user(turnId, user, `user-${turnId}`);
  events.agent(turnId, answer, `agent-${turnId}`);
  events.response(answer, `agent-${turnId}`);
  events.complete(turnId, answer);
}

describe("Codex JSONL parser", () => {
  it("extracts one user and one canonical final answer", () => {
    const events = new Events();
    events.meta();
    completeTurn(events, "turn-1", "理解当前项目", "已理解当前项目。\n\n- 完成");

    const session = parseSession(events.text(), "session.jsonl");
    expect(session.turns).toHaveLength(1);
    expect(session.turns[0].userMessages[0].text).toBe("理解当前项目");
    expect(session.turns[0].finalAnswer?.text).toBe("已理解当前项目。\n\n- 完成");
    expect(session.turns[0].finalAnswer?.sourceKind).toBe("response_item");
    expect(session.statistics.userMessageCount).toBe(1);
    expect(session.statistics.finalAnswerCount).toBe(1);
  });

  it("omits trace comments by default and rebases message headings", () => {
    const fence = String.fromCharCode(96).repeat(3);
    const events = new Events();
    events.meta();
    completeTurn(
      events,
      "turn-1",
      "# 用户标题\n\n" +
        fence +
        "text\n# 代码中的标题\n" +
        fence +
        "\n\n> # 引用标题",
      "## Codex 标题",
    );

    const session = parseSession(events.text(), "session.jsonl");
    const markdown = renderMarkdown(session);
    expect(markdown).not.toContain("<!-- source_line:");
    expect(markdown).not.toContain("<!-- turn_id:");
    expect(markdown).toContain("#### 用户标题");
    expect(markdown).toContain("##### Codex 标题");
    expect(markdown).toContain("> #### 引用标题");
    expect(markdown).toContain(fence + "text\n# 代码中的标题\n" + fence);

    const traced = renderMarkdown(session, true);
    expect(traced).toContain("<!-- source_line:");
    expect(traced).toContain("<!-- turn_id: turn-1 -->");

    for (const event of events.events) {
      delete event.ordinal;
    }
    const missingOrdinal = parseSession(events.text(), "session.jsonl");
    expect(renderMarkdown(missingOrdinal, true)).not.toContain("ordinal:");
  });

  it("protects nested fences and rebases Setext/container headings", () => {
    const fence = String.fromCharCode(96).repeat(3);
    const events = new Events();
    events.meta();
    completeTurn(
      events,
      "turn-1",
      "> " +
        fence +
        "python\n> # blockquote code\n> " +
        fence +
        "\n\n- " +
        fence +
        "text\n  # list code\n  " +
        fence +
        "\n\nSetext H1\n===\n\nSetext H2\n---\n\n- # list heading\n\n#### deep heading\n\nparagraph\n\n---\n\nnext",
      "answer",
    );

    const session = parseSession(events.text(), "session.jsonl");
    const markdown = renderMarkdown(session);
    expect(markdown).toContain(
      "> " + fence + "python\n> # blockquote code\n> " + fence,
    );
    expect(markdown).toContain(
      "- " + fence + "text\n  # list code\n  " + fence,
    );
    expect(markdown).toContain("#### Setext H1");
    expect(markdown).toContain("##### Setext H2");
    expect(markdown).toContain("- #### list heading");
    expect(markdown).toContain("###### deep heading");
    expect(markdown).toContain("\n---\n\nnext");
  });

  it("does not treat injected role=user or noise as transcript content", () => {
    const events = new Events();
    events.meta();
    events.taskStarted("turn-1");
    events.response("<environment_context>must not appear</environment_context>", "env", "", "user");
    events.response("<skills_instructions>must not appear</skills_instructions>", "dev", "", "developer");
    events.user("turn-1", "真实用户", "user-1");
    events.agent("turn-1", "commentary must not appear", "commentary-1", "commentary");
    events.add("response_item", { type: "reasoning", encrypted_content: "secret reasoning" });
    events.add("future_event", { type: "future", text: "unknown event" });
    events.agent("turn-1", "真实 final", "agent-1");
    events.response("真实 final", "agent-1");
    events.complete("turn-1", "真实 final");

    const session = parseSession(events.text(), "session.jsonl");
    const markdown = renderMarkdown(session);
    expect(markdown).toContain("真实用户");
    expect(markdown).toContain("真实 final");
    expect(markdown).not.toContain("must not appear");
    expect(markdown).not.toContain("secret reasoning");
    expect(markdown).not.toContain("unknown event");
  });

  it("supports the user_message/agent_message event schema and aborted turns", () => {
    const events = new Events();
    events.meta();
    events.taskStarted("turn-aborted");
    events.add("event_msg", { type: "user_message", message: "aborted user" });
    events.add("event_msg", { type: "turn_aborted", turn_id: "turn-aborted" });
    events.taskStarted("turn-next");
    events.response(
      "<environment_context>ignore this injected context</environment_context>",
      "injected",
      "",
      "user",
    );
    events.add("event_msg", { type: "user_message", message: "next real user" });
    events.add("event_msg", {
      type: "agent_message",
      phase: "final_answer",
      message: "next final",
    });
    events.complete("turn-next", "next final");

    const session = parseSession(events.text(), "session.jsonl");
    expect(session.turns).toHaveLength(2);
    expect(session.statistics.userMessageCount).toBe(2);
    expect(session.statistics.finalAnswerCount).toBe(1);
    expect(session.statistics.unfinishedTurnCount).toBe(1);
    expect(session.turns[0].userMessages[0].text).toBe("aborted user");
    expect(session.turns[1].userMessages[0].text).toBe("next real user");
    expect(session.turns[1].finalAnswer?.text).toBe("next final");
    expect(session.warnings).toEqual(["turn turn-aborted has UserMessage(s) but no final answer"]);
  });

  it("uses adjacent response-item turn IDs when tasks overlap", () => {
    const events = new Events();
    events.meta();
    events.taskStarted("turn-a");
    events.add("response_item", {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "context\n真实用户 A" }],
      internal_chat_message_metadata_passthrough: { turn_id: "turn-a" },
    });
    events.add("event_msg", { type: "user_message", message: "真实用户 A" });
    events.taskStarted("turn-b");
    events.add("response_item", {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "context\n真实用户 B" }],
      internal_chat_message_metadata_passthrough: { turn_id: "turn-b" },
    });
    events.add("event_msg", { type: "user_message", message: "真实用户 B" });
    events.add("event_msg", { type: "agent_message", phase: "final_answer", message: "回答 A" });
    events.add("response_item", {
      type: "message",
      role: "assistant",
      phase: "final_answer",
      content: [{ type: "output_text", text: "回答 A" }],
      internal_chat_message_metadata_passthrough: { turn_id: "turn-a" },
    });
    events.complete("turn-a", "回答 A");
    events.add("event_msg", { type: "agent_message", phase: "final_answer", message: "回答 B" });
    events.add("response_item", {
      type: "message",
      role: "assistant",
      phase: "final_answer",
      content: [{ type: "output_text", text: "回答 B" }],
      internal_chat_message_metadata_passthrough: { turn_id: "turn-b" },
    });
    events.complete("turn-b", "回答 B");

    const session = parseSession(events.text(), "session.jsonl");
    expect(session.turns.map((turn) => turn.turnId)).toEqual(["turn-a", "turn-b"]);
    expect(session.turns.flatMap((turn) => turn.userMessages.map((message) => message.text))).toEqual([
      "真实用户 A",
      "真实用户 B",
    ]);
    expect(session.turns.map((turn) => turn.finalAnswer?.text)).toEqual(["回答 A", "回答 B"]);
    expect(session.statistics.cleanTurnCount).toBe(2);
    expect(session.statistics.userMessageCount).toBe(2);
    expect(session.statistics.finalAnswerCount).toBe(2);
    expect(session.warnings).toEqual([]);
  });

  it("keeps multiple user messages in source order", () => {
    const events = new Events();
    events.meta();
    events.taskStarted("turn-1");
    events.user("turn-1", "第一条", "user-1");
    events.user("turn-1", "第二条\n\n保留空行", "user-2");
    events.agent("turn-1", "回答", "agent-1");
    events.response("回答", "agent-1");
    events.complete("turn-1", "回答");

    const session = parseSession(events.text(), "session.jsonl");
    expect(session.turns[0].userMessages.map((message) => message.text)).toEqual([
      "第一条",
      "第二条\n\n保留空行",
    ]);
  });

  it("keeps unfinished turns without fabricating a final answer", () => {
    const events = new Events();
    events.meta();
    events.taskStarted("turn-open");
    events.user("turn-open", "继续未完成任务", "user-open");
    events.add("event_msg", {
      type: "item_completed",
      turn_id: "turn-open",
      item: { type: "CommandExecution", id: "command-1", command: "ignored" },
    });

    const session = parseSession(events.text(), "session.jsonl");
    expect(session.turns[0].finalAnswer).toBeNull();
    expect(renderMarkdown(session)).toContain("> Status: unfinished");
  });

  it("reports final source conflicts and prefers response_item", () => {
    const events = new Events();
    events.meta();
    events.taskStarted("turn-1");
    events.user("turn-1", "user", "user-1");
    events.agent("turn-1", "event answer", "agent-1");
    events.response("response answer", "agent-1");
    events.complete("turn-1", "task answer");

    const session = parseSession(events.text(), "session.jsonl");
    expect(session.turns[0].finalAnswer?.text).toBe("response answer");
    expect(session.strictErrors).toHaveLength(1);
    expect(session.warnings[0]).toContain("inconsistent final answer sources");
  });

  it("fails with a line number for malformed JSON", () => {
    expect(() => parseSession('{"type":"session_meta"}\n{"type":', "broken.jsonl")).toThrow(
      MalformedJSONError,
    );
    try {
      parseSession('{"type":"session_meta"}\n{"type":', "broken.jsonl");
    } catch (error) {
      expect(error).toBeInstanceOf(MalformedJSONError);
      expect((error as MalformedJSONError).lineNumber).toBe(2);
    }
  });

  it("rejects an empty session", () => {
    expect(() => parseSession('{"type":"turn_context"}\n', "empty.jsonl")).toThrow(
      EmptySessionError,
    );
  });

  it("detects Claude Code sessions and removes IDE context and tool traffic", () => {
    const events: Record<string, unknown>[] = [
      { type: "mode", mode: "default", sessionId: "claude-session" },
      {
        type: "user",
        uuid: "user-1",
        sessionId: "claude-session",
        timestamp: "2026-08-26T00:00:01Z",
        cwd: "/tmp/project",
        version: "1.2.3",
        message: {
          role: "user",
          content: [
            { type: "text", text: "<ide_opened_file>ignore this IDE context</ide_opened_file>" },
            { type: "text", text: "请检查这个项目" },
          ],
        },
      },
      {
        type: "assistant",
        uuid: "assistant-tool-1",
        sessionId: "claude-session",
        message: {
          id: "message-1",
          role: "assistant",
          model: "claude-test",
          content: [
            { type: "thinking", thinking: "do not keep" },
            { type: "text", text: "先读取项目文件" },
            { type: "tool_use", id: "tool-1", name: "Read", input: {} },
          ],
          stop_reason: "tool_use",
        },
      },
      {
        type: "user",
        uuid: "tool-result-1",
        sessionId: "claude-session",
        sourceToolAssistantUUID: "assistant-tool-1",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool-1", content: "noise" }],
        },
      },
      {
        type: "assistant",
        uuid: "assistant-final-1",
        sessionId: "claude-session",
        timestamp: "2026-08-26T00:00:04Z",
        message: {
          id: "message-2",
          role: "assistant",
          content: [{ type: "text", text: "检查完成。" }],
          stop_reason: "end_turn",
        },
      },
      {
        type: "user",
        uuid: "command-noise",
        sessionId: "claude-session",
        message: {
          role: "user",
          content: [{ type: "text", text: "<command-name>/config</command-name>" }],
        },
      },
      {
        type: "user",
        uuid: "user-2",
        sessionId: "claude-session",
        message: {
          role: "user",
          content: [
            { type: "text", text: "<ide_selection>ignore selected code</ide_selection>" },
            { type: "text", text: "继续说明结果" },
          ],
        },
      },
      {
        type: "assistant",
        uuid: "assistant-final-2",
        sessionId: "claude-session",
        message: {
          id: "message-3",
          role: "assistant",
          content: [{ type: "text", text: "第二个结果。" }],
          stop_reason: "end_turn",
        },
      },
    ];
    const raw = `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;

    const session = parseSession(raw, "claude.jsonl");
    const markdown = renderMarkdown(session);

    expect(session.metadata.sourceFormat).toBe("claude");
    expect(session.metadata.sessionId).toBe("claude-session");
    expect(session.metadata.model).toBe("claude-test");
    expect(session.turns.map((turn) => turn.turnId)).toEqual(["user-1", "user-2"]);
    expect(session.turns.map((turn) => turn.userMessages[0].text)).toEqual([
      "请检查这个项目",
      "继续说明结果",
    ]);
    expect(session.turns.map((turn) => turn.finalAnswer?.text)).toEqual([
      "检查完成。",
      "第二个结果。",
    ]);
    expect(markdown).toContain("# Claude Code Session Replay");
    expect(markdown).not.toContain("ignore this IDE context");
    expect(markdown).not.toContain("先读取项目文件");
    expect(markdown).not.toContain("noise");
    expect(markdown).not.toContain("/config");
  });

  it("keeps a Claude Code turn unfinished when the last assistant message requests a tool", () => {
    const events: Record<string, unknown>[] = [
      {
        type: "user",
        uuid: "user-open",
        sessionId: "claude-open",
        message: { role: "user", content: "继续未完成任务" },
      },
      {
        type: "assistant",
        uuid: "assistant-open",
        sessionId: "claude-open",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "我先检查一下" }],
          stop_reason: "tool_use",
        },
      },
    ];
    const raw = `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;

    const session = parseSession(raw, "claude-open.jsonl");

    expect(session.turns).toHaveLength(1);
    expect(session.turns[0].finalAnswer).toBeNull();
    expect(session.statistics.unfinishedTurnCount).toBe(1);
  });
});
