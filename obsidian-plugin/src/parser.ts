import {
  CleanSession,
  CleanTurn,
  FinalAnswer,
  SessionMetadata,
  UserMessage,
  createEmptyStatistics,
} from "./model";

type JsonRecord = Record<string, unknown>;
type TurnKey = string;

interface FinalCandidate {
  text: string;
  timestamp: string | null;
  ordinal: number | null;
  sourceLine: number;
  sourceKind: string;
  messageId: string | null;
  explicitTurnId: string | null;
}

interface ResponseUserCandidate {
  text: string;
  timestamp: string | null;
  ordinal: number | null;
  sourceLine: number;
  messageId: string | null;
  explicitTurnId: string | null;
}

interface TurnAccumulator {
  key: TurnKey;
  turnId: string | null;
  userMessages: UserMessage[];
  finalCandidates: FinalCandidate[];
  startedAt: string | null;
  completedAt: string | null;
  firstOrdinal: number | null;
}

const KNOWN_TOP_LEVEL_TYPES = new Set([
  "session_meta",
  "event_msg",
  "response_item",
  "turn_context",
  "world_state",
  "compacted",
]);

const SOURCE_PRIORITY: Record<string, number> = {
  response_item: 1,
  event_msg_agent_message: 2,
  task_complete: 3,
};

const INJECTED_USER_MARKERS = [
  "<environment_context>",
  "<permissions instructions>",
  "<skills_instructions>",
  "<collaboration_mode>",
  "<apps_instructions>",
  "<plugins_instructions>",
  "<model_switch>",
  "<codex_internal_context",
  "# AGENTS.md instructions",
];

const RUNTIME_USER_MESSAGE_PREFIXES = [
  "<turn_aborted>\nThe user interrupted the previous turn on purpose.",
];

export type SessionSourceFormat = "auto" | "codex" | "claude";

const CLAUDE_TOP_LEVEL_TYPES = new Set([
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
]);

const CLAUDE_RUNTIME_USER_MARKERS = [
  "<ide_opened_file>",
  "<ide_selection>",
  "<task-notification>",
  "<fork-boilerplate>",
  "<local-command-caveat>",
  "<command-name>",
  "<local-command-stdout>",
  "<bash-input>",
  "<bash-stdout>",
];

const CLAUDE_FINAL_STOP_REASONS = new Set(["end_turn", "stop_sequence"]);

interface ClaudeFinalCandidate {
  text: string;
  timestamp: string | null;
  sourceLine: number;
  messageId: string | null;
  stopReason: string | null;
}

interface ClaudeTurnAccumulator {
  turnId: string | null;
  userMessages: UserMessage[];
  finalCandidates: ClaudeFinalCandidate[];
  startedAt: string | null;
}

export class SessionParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionParseError";
  }
}

export class MalformedJSONError extends SessionParseError {
  readonly lineNumber: number;

  constructor(sourceFile: string, lineNumber: number, message: string) {
    super(`${sourceFile}:${lineNumber}: malformed JSON: ${message}`);
    this.name = "MalformedJSONError";
    this.lineNumber = lineNumber;
  }
}

export class EmptySessionError extends SessionParseError {
  constructor(sourceFile: string) {
    super(`${sourceFile}: no UserMessage or final_answer could be extracted`);
    this.name = "EmptySessionError";
  }
}

function asRecord(value: unknown): JsonRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as JsonRecord;
}

function getString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function getOrdinal(event: JsonRecord): number | null {
  return typeof event.ordinal === "number" && Number.isInteger(event.ordinal)
    ? event.ordinal
    : null;
}

function getTimestamp(event: JsonRecord): string | null {
  return getString(event.timestamp);
}

function getTurnId(event: JsonRecord, payload: JsonRecord): string | null {
  return getString(payload.turn_id) ?? getString(event.turn_id);
}

function counterKey(value: unknown): string {
  return value === null || value === undefined ? "<missing>" : String(value);
}

function increment(counter: Record<string, number>, value: unknown): void {
  const key = counterKey(value);
  counter[key] = (counter[key] ?? 0) + 1;
}

function extractText(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    let foundText = false;
    const parts: string[] = [];
    for (const part of value) {
      const record = asRecord(part);
      if (record === null || typeof record.text !== "string") {
        continue;
      }
      foundText = true;
      parts.push(record.text);
    }
    return foundText ? parts.join("") : null;
  }
  const record = asRecord(value);
  return record !== null && typeof record.text === "string" ? record.text : null;
}

function metadataTurnId(payload: JsonRecord): string | null {
  const direct = getString(payload.turn_id);
  if (direct !== null && direct.length > 0) {
    return direct;
  }
  for (const key of ["internal_chat_message_metadata_passthrough", "metadata"]) {
    const metadata = asRecord(payload[key]);
    const turnId = metadata === null ? null : getString(metadata.turn_id);
    if (turnId !== null && turnId.length > 0) {
      return turnId;
    }
  }
  return null;
}

function nonEmptyString(value: unknown): string | null {
  const result = getString(value);
  return result !== null && result.length > 0 ? result : null;
}

function claudeMessage(event: JsonRecord): JsonRecord | null {
  return asRecord(event.message);
}

function claudeTextBlocks(message: JsonRecord): string[] {
  const values = Array.isArray(message.content) ? message.content : [message.content];
  const result: string[] = [];
  for (const value of values) {
    if (typeof value === "string") {
      result.push(value);
      continue;
    }
    const block = asRecord(value);
    if (block !== null && block.type === "text" && typeof block.text === "string") {
      result.push(block.text);
    }
  }
  return result;
}

function isClaudeRuntimeUserText(text: string): boolean {
  const normalized = text.trimStart();
  return CLAUDE_RUNTIME_USER_MARKERS.some((marker) => normalized.startsWith(marker));
}

function extractClaudeUserText(message: JsonRecord): string | null {
  const parts = claudeTextBlocks(message).filter((text) => !isClaudeRuntimeUserText(text));
  return parts.length === 0 ? null : parts.join("");
}

function extractClaudeAssistantText(message: JsonRecord): string | null {
  const parts = claudeTextBlocks(message);
  return parts.length === 0 ? null : parts.join("");
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  }
  const record = asRecord(value);
  if (record === null) {
    return JSON.stringify(value) ?? "null";
  }
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
    .join(",")}}`;
}

function* iterateLines(input: string): Generator<{ lineNumber: number; line: string }> {
  let lineStart = 0;
  let lineNumber = 1;
  for (let index = 0; index < input.length; index += 1) {
    if (input[index] !== "\n") {
      continue;
    }
    yield { lineNumber, line: input.slice(lineStart, index) };
    lineStart = index + 1;
    lineNumber += 1;
  }
  if (lineStart < input.length) {
    yield { lineNumber, line: input.slice(lineStart) };
  }
}

function sourceBytes(input: string): number {
  return new TextEncoder().encode(input).byteLength;
}

class StreamingSessionParser {
  readonly sourceFile: string;
  readonly metadata: SessionMetadata = {
    sessionId: null,
    startedAt: null,
    cwd: null,
    model: null,
    sourceFile: "",
    cliVersion: null,
    modelProvider: null,
    sourceFormat: "codex",
  };
  readonly turns = new Map<TurnKey, TurnAccumulator>();
  readonly messageToTurn = new Map<string, TurnKey>();
  readonly pendingResponseFinals: FinalCandidate[] = [];
  readonly pendingEventFinals: FinalCandidate[] = [];
  readonly responseUserCandidates: ResponseUserCandidate[] = [];
  readonly seenEventKeys = new Map<string, string>();
  readonly canonicalSourceLines = new Set<number>();
  readonly warnings: string[] = [];
  readonly strictErrors: string[] = [];
  readonly eventTypeCounts: Record<string, number> = {};
  readonly payloadTypeCounts: Record<string, number> = {};
  sourceLineCount = 0;
  unknownEventCount = 0;
  duplicateEventCount = 0;
  nextMissingTurn = 1;
  canonicalUserCount = 0;

  constructor(sourceFile: string) {
    this.sourceFile = sourceFile;
    this.metadata.sourceFile = sourceFile;
  }

  parse(input: string): CleanSession {
    for (const { lineNumber, line } of iterateLines(input)) {
      this.sourceLineCount = lineNumber;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        const message = error instanceof Error ? error.message : "invalid JSON";
        throw new MalformedJSONError(this.sourceFile, lineNumber, message);
      }
      this.consumeEvent(parsed, lineNumber);
    }

    this.resolvePendingResponseFinals();
    this.resolvePendingEventFinals();
    this.resolveResponseUserFallback();
    const session = this.buildSession(sourceBytes(input));
    if (!session.turns.some((turn) => turn.userMessages.length > 0 || turn.finalAnswer !== null)) {
      throw new EmptySessionError(this.sourceFile);
    }
    return session;
  }

  private consumeEvent(value: unknown, lineNumber: number): void {
    const event = asRecord(value);
    if (event === null) {
      this.unknownEventCount += 1;
      return;
    }

    const topType = event.type;
    increment(this.eventTypeCounts, topType);
    const payload = asRecord(event.payload);
    if (payload !== null) {
      increment(this.payloadTypeCounts, payload.type);
    }

    const duplicateKey = this.duplicateKey(event, payload);
    if (duplicateKey !== null) {
      const fingerprint = stableSerialize(event);
      const previous = this.seenEventKeys.get(duplicateKey);
      if (previous !== undefined) {
        this.duplicateEventCount += 1;
        if (previous !== fingerprint) {
          this.warn(`line ${lineNumber}: duplicate event key ${duplicateKey} has different content`);
        }
        return;
      }
      this.seenEventKeys.set(duplicateKey, fingerprint);
    }

    if (typeof topType !== "string" || !KNOWN_TOP_LEVEL_TYPES.has(topType)) {
      this.unknownEventCount += 1;
      return;
    }

    if (topType === "session_meta") {
      this.consumeSessionMeta(event, payload ?? {});
    } else if (topType === "event_msg") {
      this.consumeEventMessage(event, payload ?? {}, lineNumber);
    } else if (topType === "response_item") {
      this.consumeResponseItem(event, payload ?? {}, lineNumber);
    }
  }

  private duplicateKey(event: JsonRecord, payload: JsonRecord | null): string | null {
    const topType = getString(event.type);
    if (topType === "response_item" && payload !== null) {
      const id = getString(payload.id);
      return id === null ? null : `${topType}:${id}`;
    }
    if (topType === "event_msg" && payload !== null) {
      const payloadType = getString(payload.type);
      const item = asRecord(payload.item);
      const itemId = item === null ? null : getString(item.id);
      if (itemId !== null) {
        return `${topType}:${payloadType ?? "<missing>"}:${itemId}`;
      }
      if (payloadType === "task_started" || payloadType === "task_complete") {
        const turnId = getTurnId(event, payload);
        return turnId === null ? null : `${topType}:${payloadType}:${turnId}`;
      }
    }
    if (topType === "session_meta" && payload !== null) {
      const sessionId = getString(payload.session_id) ?? getString(payload.id);
      return sessionId === null ? null : `${topType}:${sessionId}`;
    }
    return null;
  }

  private consumeSessionMeta(event: JsonRecord, payload: JsonRecord): void {
    if (this.metadata.sessionId !== null) {
      return;
    }
    const modelProvider = getString(payload.model_provider);
    this.metadata.sessionId = getString(payload.session_id) ?? getString(payload.id);
    this.metadata.startedAt = getString(payload.timestamp) ?? getTimestamp(event);
    this.metadata.cwd = getString(payload.cwd);
    this.metadata.model = getString(payload.model) ?? modelProvider;
    this.metadata.cliVersion = getString(payload.cli_version);
    this.metadata.modelProvider = modelProvider;
    this.metadata.sourceFormat = "codex";
  }

  private consumeEventMessage(
    event: JsonRecord,
    payload: JsonRecord,
    lineNumber: number,
  ): void {
    const payloadType = getString(payload.type);
    const turnId = getTurnId(event, payload);
    if (payloadType === "task_started") {
      const turn = this.getTurn(turnId, false);
      turn.startedAt = getTimestamp(event) ?? turn.startedAt;
      this.observeOrdinal(turn, getOrdinal(event));
      return;
    }

    if (payloadType === "task_complete") {
      const turn = this.getTurn(turnId, true);
      turn.completedAt = getTimestamp(event) ?? turn.completedAt;
      this.observeOrdinal(turn, getOrdinal(event));
      const lastAgentMessage = getString(payload.last_agent_message);
      if (lastAgentMessage !== null) {
        this.addFinalCandidate(turn, {
          text: lastAgentMessage,
          timestamp: getTimestamp(event),
          ordinal: getOrdinal(event),
          sourceLine: lineNumber,
          sourceKind: "task_complete",
          messageId: null,
          explicitTurnId: turn.turnId,
        });
      }
      return;
    }

    if (payloadType === "turn_aborted") {
      // Close the turn for later association, but keep it unfinished because
      // no final answer was recorded.
      const turn = this.getTurn(turnId, false);
      turn.completedAt = getTimestamp(event) ?? turn.completedAt;
      this.observeOrdinal(turn, getOrdinal(event));
      return;
    }

    if (payloadType === "user_message") {
      const text = extractText(payload.message);
      if (text === null) {
        this.warn(`line ${lineNumber}: user_message has no text content`);
        return;
      }
      if (RUNTIME_USER_MESSAGE_PREFIXES.some((prefix) => text.startsWith(prefix))) {
        return;
      }
      const linkedTurnId = turnId ?? this.findResponseUserTurnId(text, lineNumber);
      const turn = this.getTurn(linkedTurnId, true, false);
      this.appendUserMessage(turn, {
        text,
        timestamp: getTimestamp(event),
        ordinal: getOrdinal(event),
        sourceLine: lineNumber,
        messageId: null,
      });
      return;
    }

    if (payloadType === "agent_message") {
      if (getString(payload.phase) !== "final_answer") {
        return;
      }
      const text = extractText(payload.message ?? payload.content);
      if (text === null) {
        this.warn(`line ${lineNumber}: final agent_message has no text content`);
        return;
      }
      const candidate: FinalCandidate = {
        text,
        timestamp: getTimestamp(event),
        ordinal: getOrdinal(event),
        sourceLine: lineNumber,
        sourceKind: "event_msg_agent_message",
        messageId: getString(payload.id),
        explicitTurnId: turnId,
      };
      if (turnId === null) {
        // The adjacent response_item final_answer carries the turn ID in
        // this event schema. Resolve this notification after reading EOF.
        this.pendingEventFinals.push(candidate);
        return;
      }
      this.addFinalCandidate(this.getTurn(turnId, false), candidate);
      return;
    }

    if (payloadType !== "item_completed") {
      return;
    }
    const item = asRecord(payload.item);
    if (item === null) {
      return;
    }
    const itemType = getString(item.type);
    const itemId = getString(item.id);
    if (itemType === "UserMessage") {
      const text = extractText(item.content);
      if (text === null) {
        this.warn(`line ${lineNumber}: UserMessage has no text content`);
        return;
      }
      const turn = this.getTurn(turnId, true);
      this.appendUserMessage(turn, {
        text,
        timestamp: getTimestamp(event),
        ordinal: getOrdinal(event),
        sourceLine: lineNumber,
        messageId: itemId,
      });
      return;
    }

    if (itemType !== "AgentMessage" || getString(item.phase) !== "final_answer") {
      return;
    }
    const text = extractText(item.content);
    if (text === null) {
      this.warn(`line ${lineNumber}: final AgentMessage has no text content`);
      return;
    }
    const turn = this.getTurn(turnId, true);
    if (itemId !== null) {
      this.rememberMessageTurn(itemId, turn, lineNumber);
    }
    this.addFinalCandidate(turn, {
      text,
      timestamp: getTimestamp(event),
      ordinal: getOrdinal(event),
      sourceLine: lineNumber,
      sourceKind: "event_msg_agent_message",
      messageId: itemId,
      explicitTurnId: turn.turnId,
    });
  }

  private consumeResponseItem(
    event: JsonRecord,
    payload: JsonRecord,
    lineNumber: number,
  ): void {
    if (getString(payload.type) === "message" && getString(payload.role) === "user") {
      const text = extractText(payload.content);
      if (text !== null) {
        this.responseUserCandidates.push({
          text,
          timestamp: getTimestamp(event),
          ordinal: getOrdinal(event),
          sourceLine: lineNumber,
          messageId: getString(payload.id),
          explicitTurnId: metadataTurnId(payload),
        });
      }
      return;
    }
    if (
      getString(payload.type) !== "message" ||
      getString(payload.role) !== "assistant" ||
      getString(payload.phase) !== "final_answer"
    ) {
      return;
    }
    const text = extractText(payload.content);
    if (text === null) {
      this.warn(`line ${lineNumber}: response_item final_answer has no text content`);
      return;
    }
    const candidate: FinalCandidate = {
      text,
      timestamp: getTimestamp(event),
      ordinal: getOrdinal(event),
      sourceLine: lineNumber,
      sourceKind: "response_item",
      messageId: getString(payload.id),
      explicitTurnId: metadataTurnId(payload),
    };
    const turnKey =
      (candidate.messageId === null ? null : this.messageToTurn.get(candidate.messageId)) ??
      (candidate.explicitTurnId === null ? null : this.existingTurnKey(candidate.explicitTurnId));
    if (turnKey === null) {
      this.pendingResponseFinals.push(candidate);
      return;
    }
    this.addFinalCandidate(this.turns.get(turnKey) as TurnAccumulator, candidate);
  }

  private resolvePendingResponseFinals(): void {
    const remaining: FinalCandidate[] = [];
    for (const candidate of this.pendingResponseFinals) {
      const turnKey =
        (candidate.messageId === null ? null : this.messageToTurn.get(candidate.messageId)) ??
        (candidate.explicitTurnId === null ? null : this.existingTurnKey(candidate.explicitTurnId));
      if (turnKey === null) {
        const matchingTaskCompletes = Array.from(this.turns.values()).filter((turn) =>
          turn.finalCandidates.some(
            (final) => final.sourceKind === "task_complete" && final.text === candidate.text,
          ),
        );
        if (matchingTaskCompletes.length > 0) {
          const turn = [...matchingTaskCompletes].sort(
            (first, second) =>
              this.taskCompleteDistance(first, candidate) - this.taskCompleteDistance(second, candidate),
          )[0];
          this.addFinalCandidate(turn, candidate);
          continue;
        }
      }
      if (turnKey !== null) {
        this.addFinalCandidate(this.turns.get(turnKey) as TurnAccumulator, candidate);
        continue;
      }

      const openTurns = Array.from(this.turns.values()).filter(
        (turn) => turn.turnId !== null && turn.userMessages.length > 0 && turn.finalCandidates.length === 0 && turn.completedAt === null,
      );
      if (openTurns.length === 1) {
        const turn = openTurns[0];
        this.warn(
          `line ${candidate.sourceLine}: response_item final_answer had no turn link; attached to the only open turn ${turn.turnId}`,
        );
        this.addFinalCandidate(turn, candidate);
      } else {
        remaining.push(candidate);
      }
    }
    for (const candidate of remaining) {
      if (candidate.explicitTurnId !== null) {
        this.addFinalCandidate(this.getTurn(candidate.explicitTurnId, false), candidate);
        continue;
      }
      this.warn(
        `line ${candidate.sourceLine}: could not associate response_item final_answer ${candidate.messageId ?? "<without id>"} with a turn`,
      );
    }
  }

  private existingTurnKey(turnId: string): TurnKey | null {
    const key = `id:${turnId}`;
    return this.turns.has(key) ? key : null;
  }

  private taskCompleteDistance(turn: TurnAccumulator, candidate: FinalCandidate): number {
    return Math.min(
      ...turn.finalCandidates
        .filter((final) => final.sourceKind === "task_complete" && final.text === candidate.text)
        .map((final) => Math.abs(final.sourceLine - candidate.sourceLine)),
    );
  }

  private findResponseUserTurnId(text: string, lineNumber: number): string | null {
    const candidates = this.responseUserCandidates.filter(
      (candidate) => candidate.explicitTurnId !== null && candidate.sourceLine < lineNumber,
    );
    const exact = candidates.filter((candidate) => candidate.text === text);
    if (exact.length > 0) {
      return [...exact].sort((first, second) => second.sourceLine - first.sourceLine)[0].explicitTurnId;
    }
    if (text.length < 4) {
      return null;
    }
    const containing = candidates.filter((candidate) => candidate.text.includes(text));
    if (containing.length === 0) {
      return null;
    }
    return [...containing].sort((first, second) => second.sourceLine - first.sourceLine)[0].explicitTurnId;
  }

  private resolvePendingEventFinals(): void {
    if (this.pendingEventFinals.length === 0) {
      return;
    }
    const linkedCandidates: Array<{ candidate: FinalCandidate; turn: TurnAccumulator }> = [];
    for (const turn of this.turns.values()) {
      for (const candidate of turn.finalCandidates) {
        if (candidate.sourceKind === "response_item" || candidate.sourceKind === "task_complete") {
          linkedCandidates.push({ candidate, turn });
        }
      }
    }

    for (const pending of this.pendingEventFinals) {
      const matches = linkedCandidates.filter(({ candidate }) => candidate.text === pending.text);
      if (matches.length > 0) {
        const matched = [...matches].sort(
          (first, second) =>
            Math.abs(first.candidate.sourceLine - pending.sourceLine) -
            Math.abs(second.candidate.sourceLine - pending.sourceLine),
        )[0];
        this.addFinalCandidate(matched.turn, {
          ...pending,
          explicitTurnId: matched.turn.turnId,
        });
        continue;
      }

      if (pending.explicitTurnId !== null) {
        this.addFinalCandidate(this.getTurn(pending.explicitTurnId, false), pending);
        continue;
      }
      this.addFinalCandidate(this.getTurn(null, false), pending);
    }
  }

  private resolveResponseUserFallback(): void {
    // response_item/role=user also contains harness-injected context. Only use
    // it when this session has no dedicated user_message/UserMessage events.
    if (this.canonicalUserCount > 0) {
      return;
    }
    for (const candidate of this.responseUserCandidates) {
      if (INJECTED_USER_MARKERS.some((marker) => candidate.text.includes(marker))) {
        continue;
      }
      if (candidate.explicitTurnId === null) {
        continue;
      }
      const turn = this.turns.get(this.keyForTurnId(candidate.explicitTurnId));
      if (turn === undefined) {
        continue;
      }
      this.appendUserMessage(turn, {
        text: candidate.text,
        timestamp: candidate.timestamp,
        ordinal: candidate.ordinal,
        sourceLine: candidate.sourceLine,
        messageId: candidate.messageId,
      });
    }
  }

  private appendUserMessage(
    turn: TurnAccumulator,
    message: {
      text: string;
      timestamp: string | null;
      ordinal: number | null;
      sourceLine: number;
      messageId: string | null;
    },
  ): void {
    if (
      (message.messageId !== null &&
        turn.userMessages.some((existing) => existing.messageId === message.messageId)) ||
      (message.messageId === null &&
        turn.userMessages.some(
          (existing) => existing.sourceLine === message.sourceLine && existing.text === message.text,
        ))
    ) {
      return;
    }
    turn.userMessages.push({
      text: message.text,
      timestamp: message.timestamp,
      ordinal: message.ordinal,
      turnId: turn.turnId,
      sourceLine: message.sourceLine,
      messageId: message.messageId,
    });
    this.canonicalUserCount += 1;
    this.observeOrdinal(turn, message.ordinal);
    if (message.messageId !== null) {
      this.rememberMessageTurn(message.messageId, turn, message.sourceLine);
    }
  }

  private rememberMessageTurn(messageId: string, turn: TurnAccumulator, lineNumber: number): void {
    const previous = this.messageToTurn.get(messageId);
    if (previous !== undefined && previous !== turn.key) {
      this.warn(`line ${lineNumber}: message id ${messageId} was associated with multiple turns`);
      return;
    }
    this.messageToTurn.set(messageId, turn.key);
  }

  private addFinalCandidate(turn: TurnAccumulator, candidate: FinalCandidate): void {
    const duplicate = turn.finalCandidates.some(
      (existing) =>
        existing.sourceKind === candidate.sourceKind &&
        existing.sourceLine === candidate.sourceLine &&
        existing.messageId === candidate.messageId &&
        existing.text === candidate.text,
    );
    if (duplicate) {
      return;
    }
    turn.finalCandidates.push(candidate);
    this.observeOrdinal(turn, candidate.ordinal);
  }

  private getTurn(
    turnId: string | null,
    allowActiveFallback: boolean,
    warnOnActiveFallback = true,
  ): TurnAccumulator {
    if (turnId !== null) {
      return this.turns.get(this.keyForTurnId(turnId)) as TurnAccumulator;
    }
    if (allowActiveFallback) {
      const active = Array.from(this.turns.values()).filter(
        (turn) => turn.turnId !== null && turn.completedAt === null,
      );
      if (active.length === 1) {
        if (warnOnActiveFallback) {
          this.warn(`an event without turn_id was attached to the only open turn ${active[0].turnId}`);
        }
        return active[0];
      }
    }
    const key = `missing:${this.nextMissingTurn}`;
    this.nextMissingTurn += 1;
    const turn: TurnAccumulator = {
      key,
      turnId: null,
      userMessages: [],
      finalCandidates: [],
      startedAt: null,
      completedAt: null,
      firstOrdinal: null,
    };
    this.turns.set(key, turn);
    this.warn("an event without turn_id created an unlinked turn");
    return turn;
  }

  private keyForTurnId(turnId: string): TurnKey {
    const key = `id:${turnId}`;
    if (!this.turns.has(key)) {
      this.turns.set(key, {
        key,
        turnId,
        userMessages: [],
        finalCandidates: [],
        startedAt: null,
        completedAt: null,
        firstOrdinal: null,
      });
    }
    return key;
  }

  private observeOrdinal(turn: TurnAccumulator, ordinal: number | null): void {
    if (ordinal !== null && (turn.firstOrdinal === null || ordinal < turn.firstOrdinal)) {
      turn.firstOrdinal = ordinal;
    }
  }

  private buildSession(bytes: number): CleanSession {
    const cleanTurns: CleanTurn[] = [];
    for (const accumulator of this.turns.values()) {
      accumulator.userMessages.sort(
        (first, second) =>
          (first.ordinal ?? Number.MAX_SAFE_INTEGER) - (second.ordinal ?? Number.MAX_SAFE_INTEGER) ||
          first.sourceLine - second.sourceLine,
      );
      const finalAnswer = this.chooseFinal(accumulator);
      if (accumulator.userMessages.length > 0 && finalAnswer === null) {
        this.warn(`turn ${accumulator.turnId ?? "<unknown>"} has UserMessage(s) but no final answer`);
      }
      for (const message of accumulator.userMessages) {
        this.canonicalSourceLines.add(message.sourceLine);
      }
      if (finalAnswer !== null) {
        this.canonicalSourceLines.add(finalAnswer.sourceLine);
      }
      cleanTurns.push({
        turnId: accumulator.turnId,
        userMessages: accumulator.userMessages,
        finalAnswer,
        startedAt: accumulator.startedAt,
        completedAt: accumulator.completedAt,
        firstOrdinal: accumulator.firstOrdinal,
        status: finalAnswer === null ? "unfinished" : "complete",
      });
    }

    // Some real Codex writers omit ordinal entirely. In that schema the
    // insertion order of this.turns is the source order; sorting by turnId
    // would reorder the conversation.
    if (cleanTurns.some((turn) => turn.firstOrdinal !== null)) {
      cleanTurns.sort(
        (first, second) =>
          (first.firstOrdinal ?? Number.MAX_SAFE_INTEGER) - (second.firstOrdinal ?? Number.MAX_SAFE_INTEGER) ||
          (first.turnId ?? "").localeCompare(second.turnId ?? ""),
      );
    }
    const statistics = createEmptyStatistics(bytes);
    statistics.sourceLineCount = this.sourceLineCount;
    statistics.cleanTurnCount = cleanTurns.length;
    statistics.userMessageCount = cleanTurns.reduce((count, turn) => count + turn.userMessages.length, 0);
    statistics.finalAnswerCount = cleanTurns.filter((turn) => turn.finalAnswer !== null).length;
    statistics.unfinishedTurnCount = cleanTurns.filter((turn) => turn.finalAnswer === null).length;
    statistics.ignoredEventCount = Math.max(0, this.sourceLineCount - this.canonicalSourceLines.size);
    statistics.canonicalSourceLineCount = this.canonicalSourceLines.size;
    statistics.duplicateEventCount = this.duplicateEventCount;
    statistics.unknownEventCount = this.unknownEventCount;
    statistics.eventTypeCounts = { ...this.eventTypeCounts };
    statistics.payloadTypeCounts = { ...this.payloadTypeCounts };
    statistics.warningsCount = this.warnings.length;
    return {
      metadata: { ...this.metadata },
      turns: cleanTurns,
      statistics,
      warnings: [...this.warnings],
      strictErrors: [...this.strictErrors],
    };
  }

  private chooseFinal(turn: TurnAccumulator): FinalAnswer | null {
    if (turn.finalCandidates.length === 0) {
      return null;
    }
    const texts = new Set(turn.finalCandidates.map((candidate) => candidate.text));
    if (texts.size > 1) {
      const sources = turn.finalCandidates
        .map((candidate) => `${candidate.sourceKind}@line ${candidate.sourceLine}`)
        .join(", ");
      const message = `turn ${turn.turnId ?? "<unknown>"} has inconsistent final answer sources: ${sources}`;
      this.warn(message);
      this.strictErrors.push(message);
    }
    const chosen = [...turn.finalCandidates].sort(
      (first, second) =>
        (SOURCE_PRIORITY[first.sourceKind] ?? 99) - (SOURCE_PRIORITY[second.sourceKind] ?? 99) ||
        (first.ordinal ?? Number.MAX_SAFE_INTEGER) - (second.ordinal ?? Number.MAX_SAFE_INTEGER) ||
        first.sourceLine - second.sourceLine,
    )[0];
    return {
      text: chosen.text,
      timestamp: chosen.timestamp,
      ordinal: chosen.ordinal,
      turnId: turn.turnId,
      sourceLine: chosen.sourceLine,
      sourceKind: chosen.sourceKind,
      messageId: chosen.messageId,
    };
  }

  private warn(message: string): void {
    if (!this.warnings.includes(message)) {
      this.warnings.push(message);
    }
  }
}

class ClaudeSessionParser {
  readonly sourceFile: string;
  readonly metadata: SessionMetadata = {
    sessionId: null,
    startedAt: null,
    cwd: null,
    model: null,
    sourceFile: "",
    cliVersion: null,
    modelProvider: null,
    sourceFormat: "claude",
  };
  readonly turns: ClaudeTurnAccumulator[] = [];
  readonly warnings: string[] = [];
  readonly strictErrors: string[] = [];
  readonly seenEventKeys = new Map<string, string>();
  readonly canonicalSourceLines = new Set<number>();
  readonly eventTypeCounts: Record<string, number> = {};
  readonly payloadTypeCounts: Record<string, number> = {};
  currentTurn: ClaudeTurnAccumulator | null = null;
  sourceLineCount = 0;
  unknownEventCount = 0;
  duplicateEventCount = 0;

  constructor(sourceFile: string) {
    this.sourceFile = sourceFile;
    this.metadata.sourceFile = sourceFile;
  }

  parse(input: string): CleanSession {
    for (const { lineNumber, line } of iterateLines(input)) {
      this.sourceLineCount = lineNumber;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        const message = error instanceof Error ? error.message : "invalid JSON";
        throw new MalformedJSONError(this.sourceFile, lineNumber, message);
      }
      this.consumeEvent(parsed, lineNumber);
    }

    this.finishCurrentTurn();
    const session = this.buildSession(sourceBytes(input));
    if (!session.turns.some((turn) => turn.userMessages.length > 0 || turn.finalAnswer !== null)) {
      throw new EmptySessionError(this.sourceFile);
    }
    return session;
  }

  private consumeEvent(value: unknown, lineNumber: number): void {
    const event = asRecord(value);
    if (event === null) {
      this.unknownEventCount += 1;
      return;
    }

    const eventType = getString(event.type);
    increment(this.eventTypeCounts, event.type);
    if (eventType === null || !CLAUDE_TOP_LEVEL_TYPES.has(eventType)) {
      this.unknownEventCount += 1;
      return;
    }

    const duplicateKey = this.duplicateKey(event, eventType);
    if (duplicateKey !== null) {
      const fingerprint = stableSerialize(event);
      const previous = this.seenEventKeys.get(duplicateKey);
      if (previous !== undefined) {
        this.duplicateEventCount += 1;
        if (previous !== fingerprint) {
          this.warn(`line ${lineNumber}: duplicate event key ${duplicateKey} has different content`);
        }
        return;
      }
      this.seenEventKeys.set(duplicateKey, fingerprint);
    }

    this.observeMetadata(event);
    if (eventType === "user") {
      this.consumeUser(event, lineNumber);
    } else if (eventType === "assistant") {
      this.consumeAssistant(event, lineNumber);
    }
  }

  private duplicateKey(event: JsonRecord, eventType: string): string | null {
    const eventId = nonEmptyString(event.uuid);
    return eventId === null ? null : `${eventType}:${eventId}`;
  }

  private observeMetadata(event: JsonRecord): void {
    if (this.metadata.sessionId === null) {
      this.metadata.sessionId =
        nonEmptyString(event.sessionId) ?? nonEmptyString(event.session_id);
    }
    if (this.metadata.startedAt === null) {
      this.metadata.startedAt = getTimestamp(event);
    }
    if (this.metadata.cwd === null) {
      this.metadata.cwd = nonEmptyString(event.cwd);
    }
    if (this.metadata.cliVersion === null) {
      this.metadata.cliVersion = nonEmptyString(event.version);
    }
    const message = claudeMessage(event);
    if (this.metadata.model === null && message !== null) {
      this.metadata.model = nonEmptyString(message.model);
    }
  }

  private consumeUser(event: JsonRecord, lineNumber: number): void {
    const message = claudeMessage(event);
    if (message === null || getString(message.role) !== "user") {
      return;
    }
    const text = extractClaudeUserText(message);
    if (text === null) {
      return;
    }

    this.finishCurrentTurn();
    const turnId = nonEmptyString(event.uuid);
    const turn: ClaudeTurnAccumulator = {
      turnId,
      userMessages: [],
      finalCandidates: [],
      startedAt: getTimestamp(event),
    };
    turn.userMessages.push({
      text,
      timestamp: getTimestamp(event),
      ordinal: null,
      turnId,
      sourceLine: lineNumber,
      messageId: nonEmptyString(event.uuid),
    });
    this.currentTurn = turn;
  }

  private consumeAssistant(event: JsonRecord, lineNumber: number): void {
    const message = claudeMessage(event);
    if (message === null || getString(message.role) !== "assistant") {
      return;
    }
    const text = extractClaudeAssistantText(message);
    if (text === null) {
      return;
    }

    if (this.currentTurn === null) {
      this.currentTurn = {
        turnId: null,
        userMessages: [],
        finalCandidates: [],
        startedAt: null,
      };
    }
    this.currentTurn.finalCandidates.push({
      text,
      timestamp: getTimestamp(event),
      sourceLine: lineNumber,
      messageId: nonEmptyString(message.id) ?? nonEmptyString(event.uuid),
      stopReason: nonEmptyString(message.stop_reason),
    });
  }

  private finishCurrentTurn(): void {
    if (this.currentTurn === null) {
      return;
    }
    this.turns.push(this.currentTurn);
    this.currentTurn = null;
  }

  private chooseFinal(
    turn: ClaudeTurnAccumulator,
  ): { candidate: ClaudeFinalCandidate; sourceKind: string } | null {
    if (turn.finalCandidates.length === 0) {
      return null;
    }

    const explicit = turn.finalCandidates.filter((candidate) =>
      candidate.stopReason !== null && CLAUDE_FINAL_STOP_REASONS.has(candidate.stopReason),
    );
    let chosen: ClaudeFinalCandidate;
    let sourceKind: string;
    if (explicit.length > 0) {
      chosen = explicit[explicit.length - 1];
      sourceKind = "claude_assistant_final";
    } else {
      chosen = turn.finalCandidates[turn.finalCandidates.length - 1];
      if (chosen.stopReason === "tool_use") {
        return null;
      }
      sourceKind = "claude_assistant_fallback";
      this.warn(
        `turn ${turn.turnId ?? "<unknown>"} had no explicit final stop reason; used the last assistant text`,
      );
    }

    const candidates = explicit.length > 0 ? explicit : turn.finalCandidates;
    const texts = new Set(candidates.map((candidate) => candidate.text));
    if (texts.size > 1) {
      const warning =
        `turn ${turn.turnId ?? "<unknown>"} has inconsistent Claude final answer sources`;
      this.warn(warning);
      this.strictErrors.push(warning);
    }
    return { candidate: chosen, sourceKind };
  }

  private buildSession(bytes: number): CleanSession {
    const cleanTurns: CleanTurn[] = [];
    for (const accumulator of this.turns) {
      const chosen = this.chooseFinal(accumulator);
      let finalAnswer: FinalAnswer | null = null;
      let completedAt: string | null = null;
      if (chosen !== null) {
        finalAnswer = {
          text: chosen.candidate.text,
          timestamp: chosen.candidate.timestamp,
          ordinal: null,
          turnId: accumulator.turnId,
          sourceLine: chosen.candidate.sourceLine,
          sourceKind: chosen.sourceKind,
          messageId: chosen.candidate.messageId,
        };
        completedAt = chosen.candidate.timestamp;
        this.canonicalSourceLines.add(chosen.candidate.sourceLine);
      }
      if (accumulator.userMessages.length > 0 && finalAnswer === null) {
        this.warn(
          `turn ${accumulator.turnId ?? "<unknown>"} has UserMessage(s) but no final answer`,
        );
      }
      for (const message of accumulator.userMessages) {
        this.canonicalSourceLines.add(message.sourceLine);
      }
      cleanTurns.push({
        turnId: accumulator.turnId,
        userMessages: accumulator.userMessages,
        finalAnswer,
        startedAt: accumulator.startedAt,
        completedAt,
        firstOrdinal: null,
        status: finalAnswer === null ? "unfinished" : "complete",
      });
    }

    const statistics = createEmptyStatistics(bytes);
    statistics.sourceLineCount = this.sourceLineCount;
    statistics.cleanTurnCount = cleanTurns.length;
    statistics.userMessageCount = cleanTurns.reduce(
      (count, turn) => count + turn.userMessages.length,
      0,
    );
    statistics.finalAnswerCount = cleanTurns.filter((turn) => turn.finalAnswer !== null).length;
    statistics.unfinishedTurnCount = cleanTurns.filter((turn) => turn.finalAnswer === null).length;
    statistics.ignoredEventCount = Math.max(
      0,
      this.sourceLineCount - this.canonicalSourceLines.size,
    );
    statistics.canonicalSourceLineCount = this.canonicalSourceLines.size;
    statistics.duplicateEventCount = this.duplicateEventCount;
    statistics.unknownEventCount = this.unknownEventCount;
    statistics.eventTypeCounts = { ...this.eventTypeCounts };
    statistics.payloadTypeCounts = { ...this.payloadTypeCounts };
    statistics.warningsCount = this.warnings.length;
    return {
      metadata: { ...this.metadata },
      turns: cleanTurns,
      statistics,
      warnings: [...this.warnings],
      strictErrors: [...this.strictErrors],
    };
  }

  private warn(message: string): void {
    if (!this.warnings.includes(message)) {
      this.warnings.push(message);
    }
  }
}

function detectSourceFormat(input: string): "codex" | "claude" {
  for (const { line } of iterateLines(input)) {
    if (line.trim().length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return "codex";
    }
    const event = asRecord(parsed);
    return event !== null && typeof event.type === "string" && CLAUDE_TOP_LEVEL_TYPES.has(event.type)
      ? "claude"
      : "codex";
  }
  return "codex";
}

export function parseSession(
  input: string,
  sourceFile: string,
  sourceFormat: SessionSourceFormat = "auto",
): CleanSession {
  if (sourceFormat !== "auto" && sourceFormat !== "codex" && sourceFormat !== "claude") {
    throw new Error("sourceFormat must be one of: auto, codex, claude");
  }
  const detected = sourceFormat === "auto" ? detectSourceFormat(input) : sourceFormat;
  return detected === "claude"
    ? new ClaudeSessionParser(sourceFile).parse(input)
    : new StreamingSessionParser(sourceFile).parse(input);
}
