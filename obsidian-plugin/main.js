var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/main.ts
var main_exports = {};
__export(main_exports, {
  default: () => CodexSessionReplayPlugin
});
module.exports = __toCommonJS(main_exports);
var import_obsidian = require("obsidian");

// src/model.ts
var FORMAT_VERSION = 1;
function createEmptyStatistics(sourceBytes2) {
  return {
    sourceBytes: sourceBytes2,
    sourceLineCount: 0,
    cleanTurnCount: 0,
    userMessageCount: 0,
    finalAnswerCount: 0,
    unfinishedTurnCount: 0,
    ignoredEventCount: 0,
    canonicalSourceLineCount: 0,
    duplicateEventCount: 0,
    unknownEventCount: 0,
    eventTypeCounts: {},
    payloadTypeCounts: {},
    warningsCount: 0,
    outputBytes: null,
    reductionRatio: null
  };
}

// src/parser.ts
var KNOWN_TOP_LEVEL_TYPES = /* @__PURE__ */ new Set([
  "session_meta",
  "event_msg",
  "response_item",
  "turn_context",
  "world_state",
  "compacted"
]);
var SOURCE_PRIORITY = {
  response_item: 1,
  event_msg_agent_message: 2,
  task_complete: 3
};
var INJECTED_USER_MARKERS = [
  "<environment_context>",
  "<permissions instructions>",
  "<skills_instructions>",
  "<collaboration_mode>",
  "<apps_instructions>",
  "<plugins_instructions>",
  "<model_switch>",
  "<codex_internal_context",
  "# AGENTS.md instructions"
];
var RUNTIME_USER_MESSAGE_PREFIXES = [
  "<turn_aborted>\nThe user interrupted the previous turn on purpose."
];
var CLAUDE_TOP_LEVEL_TYPES = /* @__PURE__ */ new Set([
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
  "user"
]);
var CLAUDE_RUNTIME_USER_MARKERS = [
  "<ide_opened_file>",
  "<ide_selection>",
  "<task-notification>",
  "<fork-boilerplate>",
  "<local-command-caveat>",
  "<command-name>",
  "<local-command-stdout>",
  "<bash-input>",
  "<bash-stdout>"
];
var CLAUDE_FINAL_STOP_REASONS = /* @__PURE__ */ new Set(["end_turn", "stop_sequence"]);
var SessionParseError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "SessionParseError";
  }
};
var MalformedJSONError = class extends SessionParseError {
  constructor(sourceFile, lineNumber, message) {
    super(`${sourceFile}:${lineNumber}: malformed JSON: ${message}`);
    this.name = "MalformedJSONError";
    this.lineNumber = lineNumber;
  }
};
var EmptySessionError = class extends SessionParseError {
  constructor(sourceFile) {
    super(`${sourceFile}: no UserMessage or final_answer could be extracted`);
    this.name = "EmptySessionError";
  }
};
function asRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value;
}
function getString(value) {
  return typeof value === "string" ? value : null;
}
function getOrdinal(event) {
  return typeof event.ordinal === "number" && Number.isInteger(event.ordinal) ? event.ordinal : null;
}
function getTimestamp(event) {
  return getString(event.timestamp);
}
function getTurnId(event, payload) {
  var _a;
  return (_a = getString(payload.turn_id)) != null ? _a : getString(event.turn_id);
}
function counterKey(value) {
  return value === null || value === void 0 ? "<missing>" : String(value);
}
function increment(counter, value) {
  var _a;
  const key = counterKey(value);
  counter[key] = ((_a = counter[key]) != null ? _a : 0) + 1;
}
function extractText(value) {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    let foundText = false;
    const parts = [];
    for (const part of value) {
      const record2 = asRecord(part);
      if (record2 === null || typeof record2.text !== "string") {
        continue;
      }
      foundText = true;
      parts.push(record2.text);
    }
    return foundText ? parts.join("") : null;
  }
  const record = asRecord(value);
  return record !== null && typeof record.text === "string" ? record.text : null;
}
function metadataTurnId(payload) {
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
function nonEmptyString(value) {
  const result = getString(value);
  return result !== null && result.length > 0 ? result : null;
}
function claudeMessage(event) {
  return asRecord(event.message);
}
function claudeTextBlocks(message) {
  const values = Array.isArray(message.content) ? message.content : [message.content];
  const result = [];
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
function isClaudeRuntimeUserText(text) {
  const normalized = text.trimStart();
  return CLAUDE_RUNTIME_USER_MARKERS.some((marker) => normalized.startsWith(marker));
}
function extractClaudeUserText(message) {
  const parts = claudeTextBlocks(message).filter((text) => !isClaudeRuntimeUserText(text));
  return parts.length === 0 ? null : parts.join("");
}
function extractClaudeAssistantText(message) {
  const parts = claudeTextBlocks(message);
  return parts.length === 0 ? null : parts.join("");
}
function stableSerialize(value) {
  var _a;
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  }
  const record = asRecord(value);
  if (record === null) {
    return (_a = JSON.stringify(value)) != null ? _a : "null";
  }
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`).join(",")}}`;
}
function* iterateLines(input) {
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
function sourceBytes(input) {
  return new TextEncoder().encode(input).byteLength;
}
var StreamingSessionParser = class {
  constructor(sourceFile) {
    this.metadata = {
      sessionId: null,
      startedAt: null,
      cwd: null,
      model: null,
      sourceFile: "",
      cliVersion: null,
      modelProvider: null,
      sourceFormat: "codex"
    };
    this.turns = /* @__PURE__ */ new Map();
    this.messageToTurn = /* @__PURE__ */ new Map();
    this.pendingResponseFinals = [];
    this.pendingEventFinals = [];
    this.responseUserCandidates = [];
    this.seenEventKeys = /* @__PURE__ */ new Map();
    this.canonicalSourceLines = /* @__PURE__ */ new Set();
    this.warnings = [];
    this.strictErrors = [];
    this.eventTypeCounts = {};
    this.payloadTypeCounts = {};
    this.sourceLineCount = 0;
    this.unknownEventCount = 0;
    this.duplicateEventCount = 0;
    this.nextMissingTurn = 1;
    this.canonicalUserCount = 0;
    this.sourceFile = sourceFile;
    this.metadata.sourceFile = sourceFile;
  }
  parse(input) {
    for (const { lineNumber, line } of iterateLines(input)) {
      this.sourceLineCount = lineNumber;
      let parsed;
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
  consumeEvent(value, lineNumber) {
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
      if (previous !== void 0) {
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
      this.consumeSessionMeta(event, payload != null ? payload : {});
    } else if (topType === "event_msg") {
      this.consumeEventMessage(event, payload != null ? payload : {}, lineNumber);
    } else if (topType === "response_item") {
      this.consumeResponseItem(event, payload != null ? payload : {}, lineNumber);
    }
  }
  duplicateKey(event, payload) {
    var _a;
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
        return `${topType}:${payloadType != null ? payloadType : "<missing>"}:${itemId}`;
      }
      if (payloadType === "task_started" || payloadType === "task_complete") {
        const turnId = getTurnId(event, payload);
        return turnId === null ? null : `${topType}:${payloadType}:${turnId}`;
      }
    }
    if (topType === "session_meta" && payload !== null) {
      const sessionId = (_a = getString(payload.session_id)) != null ? _a : getString(payload.id);
      return sessionId === null ? null : `${topType}:${sessionId}`;
    }
    return null;
  }
  consumeSessionMeta(event, payload) {
    var _a, _b, _c;
    if (this.metadata.sessionId !== null) {
      return;
    }
    const modelProvider = getString(payload.model_provider);
    this.metadata.sessionId = (_a = getString(payload.session_id)) != null ? _a : getString(payload.id);
    this.metadata.startedAt = (_b = getString(payload.timestamp)) != null ? _b : getTimestamp(event);
    this.metadata.cwd = getString(payload.cwd);
    this.metadata.model = (_c = getString(payload.model)) != null ? _c : modelProvider;
    this.metadata.cliVersion = getString(payload.cli_version);
    this.metadata.modelProvider = modelProvider;
    this.metadata.sourceFormat = "codex";
  }
  consumeEventMessage(event, payload, lineNumber) {
    var _a, _b, _c, _d;
    const payloadType = getString(payload.type);
    const turnId = getTurnId(event, payload);
    if (payloadType === "task_started") {
      const turn2 = this.getTurn(turnId, false);
      turn2.startedAt = (_a = getTimestamp(event)) != null ? _a : turn2.startedAt;
      this.observeOrdinal(turn2, getOrdinal(event));
      return;
    }
    if (payloadType === "task_complete") {
      const turn2 = this.getTurn(turnId, true);
      turn2.completedAt = (_b = getTimestamp(event)) != null ? _b : turn2.completedAt;
      this.observeOrdinal(turn2, getOrdinal(event));
      const lastAgentMessage = getString(payload.last_agent_message);
      if (lastAgentMessage !== null) {
        this.addFinalCandidate(turn2, {
          text: lastAgentMessage,
          timestamp: getTimestamp(event),
          ordinal: getOrdinal(event),
          sourceLine: lineNumber,
          sourceKind: "task_complete",
          messageId: null,
          explicitTurnId: turn2.turnId
        });
      }
      return;
    }
    if (payloadType === "turn_aborted") {
      const turn2 = this.getTurn(turnId, false);
      turn2.completedAt = (_c = getTimestamp(event)) != null ? _c : turn2.completedAt;
      this.observeOrdinal(turn2, getOrdinal(event));
      return;
    }
    if (payloadType === "user_message") {
      const text2 = extractText(payload.message);
      if (text2 === null) {
        this.warn(`line ${lineNumber}: user_message has no text content`);
        return;
      }
      if (RUNTIME_USER_MESSAGE_PREFIXES.some((prefix) => text2.startsWith(prefix))) {
        return;
      }
      const linkedTurnId = turnId != null ? turnId : this.findResponseUserTurnId(text2, lineNumber);
      const turn2 = this.getTurn(linkedTurnId, true, false);
      this.appendUserMessage(turn2, {
        text: text2,
        timestamp: getTimestamp(event),
        ordinal: getOrdinal(event),
        sourceLine: lineNumber,
        messageId: null
      });
      return;
    }
    if (payloadType === "agent_message") {
      if (getString(payload.phase) !== "final_answer") {
        return;
      }
      const text2 = extractText((_d = payload.message) != null ? _d : payload.content);
      if (text2 === null) {
        this.warn(`line ${lineNumber}: final agent_message has no text content`);
        return;
      }
      const candidate = {
        text: text2,
        timestamp: getTimestamp(event),
        ordinal: getOrdinal(event),
        sourceLine: lineNumber,
        sourceKind: "event_msg_agent_message",
        messageId: getString(payload.id),
        explicitTurnId: turnId
      };
      if (turnId === null) {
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
      const text2 = extractText(item.content);
      if (text2 === null) {
        this.warn(`line ${lineNumber}: UserMessage has no text content`);
        return;
      }
      const turn2 = this.getTurn(turnId, true);
      this.appendUserMessage(turn2, {
        text: text2,
        timestamp: getTimestamp(event),
        ordinal: getOrdinal(event),
        sourceLine: lineNumber,
        messageId: itemId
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
      explicitTurnId: turn.turnId
    });
  }
  consumeResponseItem(event, payload, lineNumber) {
    var _a;
    if (getString(payload.type) === "message" && getString(payload.role) === "user") {
      const text2 = extractText(payload.content);
      if (text2 !== null) {
        this.responseUserCandidates.push({
          text: text2,
          timestamp: getTimestamp(event),
          ordinal: getOrdinal(event),
          sourceLine: lineNumber,
          messageId: getString(payload.id),
          explicitTurnId: metadataTurnId(payload)
        });
      }
      return;
    }
    if (getString(payload.type) !== "message" || getString(payload.role) !== "assistant" || getString(payload.phase) !== "final_answer") {
      return;
    }
    const text = extractText(payload.content);
    if (text === null) {
      this.warn(`line ${lineNumber}: response_item final_answer has no text content`);
      return;
    }
    const candidate = {
      text,
      timestamp: getTimestamp(event),
      ordinal: getOrdinal(event),
      sourceLine: lineNumber,
      sourceKind: "response_item",
      messageId: getString(payload.id),
      explicitTurnId: metadataTurnId(payload)
    };
    const turnKey = (_a = candidate.messageId === null ? null : this.messageToTurn.get(candidate.messageId)) != null ? _a : candidate.explicitTurnId === null ? null : this.existingTurnKey(candidate.explicitTurnId);
    if (turnKey === null) {
      this.pendingResponseFinals.push(candidate);
      return;
    }
    this.addFinalCandidate(this.turns.get(turnKey), candidate);
  }
  resolvePendingResponseFinals() {
    var _a, _b;
    const remaining = [];
    for (const candidate of this.pendingResponseFinals) {
      const turnKey = (_a = candidate.messageId === null ? null : this.messageToTurn.get(candidate.messageId)) != null ? _a : candidate.explicitTurnId === null ? null : this.existingTurnKey(candidate.explicitTurnId);
      if (turnKey === null) {
        const matchingTaskCompletes = Array.from(this.turns.values()).filter(
          (turn) => turn.finalCandidates.some(
            (final) => final.sourceKind === "task_complete" && final.text === candidate.text
          )
        );
        if (matchingTaskCompletes.length > 0) {
          const turn = [...matchingTaskCompletes].sort(
            (first, second) => this.taskCompleteDistance(first, candidate) - this.taskCompleteDistance(second, candidate)
          )[0];
          this.addFinalCandidate(turn, candidate);
          continue;
        }
      }
      if (turnKey !== null) {
        this.addFinalCandidate(this.turns.get(turnKey), candidate);
        continue;
      }
      const openTurns = Array.from(this.turns.values()).filter(
        (turn) => turn.turnId !== null && turn.userMessages.length > 0 && turn.finalCandidates.length === 0 && turn.completedAt === null
      );
      if (openTurns.length === 1) {
        const turn = openTurns[0];
        this.warn(
          `line ${candidate.sourceLine}: response_item final_answer had no turn link; attached to the only open turn ${turn.turnId}`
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
        `line ${candidate.sourceLine}: could not associate response_item final_answer ${(_b = candidate.messageId) != null ? _b : "<without id>"} with a turn`
      );
    }
  }
  existingTurnKey(turnId) {
    const key = `id:${turnId}`;
    return this.turns.has(key) ? key : null;
  }
  taskCompleteDistance(turn, candidate) {
    return Math.min(
      ...turn.finalCandidates.filter((final) => final.sourceKind === "task_complete" && final.text === candidate.text).map((final) => Math.abs(final.sourceLine - candidate.sourceLine))
    );
  }
  findResponseUserTurnId(text, lineNumber) {
    const candidates = this.responseUserCandidates.filter(
      (candidate) => candidate.explicitTurnId !== null && candidate.sourceLine < lineNumber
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
  resolvePendingEventFinals() {
    if (this.pendingEventFinals.length === 0) {
      return;
    }
    const linkedCandidates = [];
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
          (first, second) => Math.abs(first.candidate.sourceLine - pending.sourceLine) - Math.abs(second.candidate.sourceLine - pending.sourceLine)
        )[0];
        this.addFinalCandidate(matched.turn, {
          ...pending,
          explicitTurnId: matched.turn.turnId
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
  resolveResponseUserFallback() {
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
      if (turn === void 0) {
        continue;
      }
      this.appendUserMessage(turn, {
        text: candidate.text,
        timestamp: candidate.timestamp,
        ordinal: candidate.ordinal,
        sourceLine: candidate.sourceLine,
        messageId: candidate.messageId
      });
    }
  }
  appendUserMessage(turn, message) {
    if (message.messageId !== null && turn.userMessages.some((existing) => existing.messageId === message.messageId) || message.messageId === null && turn.userMessages.some(
      (existing) => existing.sourceLine === message.sourceLine && existing.text === message.text
    )) {
      return;
    }
    turn.userMessages.push({
      text: message.text,
      timestamp: message.timestamp,
      ordinal: message.ordinal,
      turnId: turn.turnId,
      sourceLine: message.sourceLine,
      messageId: message.messageId
    });
    this.canonicalUserCount += 1;
    this.observeOrdinal(turn, message.ordinal);
    if (message.messageId !== null) {
      this.rememberMessageTurn(message.messageId, turn, message.sourceLine);
    }
  }
  rememberMessageTurn(messageId, turn, lineNumber) {
    const previous = this.messageToTurn.get(messageId);
    if (previous !== void 0 && previous !== turn.key) {
      this.warn(`line ${lineNumber}: message id ${messageId} was associated with multiple turns`);
      return;
    }
    this.messageToTurn.set(messageId, turn.key);
  }
  addFinalCandidate(turn, candidate) {
    const duplicate = turn.finalCandidates.some(
      (existing) => existing.sourceKind === candidate.sourceKind && existing.sourceLine === candidate.sourceLine && existing.messageId === candidate.messageId && existing.text === candidate.text
    );
    if (duplicate) {
      return;
    }
    turn.finalCandidates.push(candidate);
    this.observeOrdinal(turn, candidate.ordinal);
  }
  getTurn(turnId, allowActiveFallback, warnOnActiveFallback = true) {
    if (turnId !== null) {
      return this.turns.get(this.keyForTurnId(turnId));
    }
    if (allowActiveFallback) {
      const active = Array.from(this.turns.values()).filter(
        (turn2) => turn2.turnId !== null && turn2.completedAt === null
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
    const turn = {
      key,
      turnId: null,
      userMessages: [],
      finalCandidates: [],
      startedAt: null,
      completedAt: null,
      firstOrdinal: null
    };
    this.turns.set(key, turn);
    this.warn("an event without turn_id created an unlinked turn");
    return turn;
  }
  keyForTurnId(turnId) {
    const key = `id:${turnId}`;
    if (!this.turns.has(key)) {
      this.turns.set(key, {
        key,
        turnId,
        userMessages: [],
        finalCandidates: [],
        startedAt: null,
        completedAt: null,
        firstOrdinal: null
      });
    }
    return key;
  }
  observeOrdinal(turn, ordinal) {
    if (ordinal !== null && (turn.firstOrdinal === null || ordinal < turn.firstOrdinal)) {
      turn.firstOrdinal = ordinal;
    }
  }
  buildSession(bytes) {
    var _a;
    const cleanTurns = [];
    for (const accumulator of this.turns.values()) {
      accumulator.userMessages.sort(
        (first, second) => {
          var _a2, _b;
          return ((_a2 = first.ordinal) != null ? _a2 : Number.MAX_SAFE_INTEGER) - ((_b = second.ordinal) != null ? _b : Number.MAX_SAFE_INTEGER) || first.sourceLine - second.sourceLine;
        }
      );
      const finalAnswer = this.chooseFinal(accumulator);
      if (accumulator.userMessages.length > 0 && finalAnswer === null) {
        this.warn(`turn ${(_a = accumulator.turnId) != null ? _a : "<unknown>"} has UserMessage(s) but no final answer`);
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
        status: finalAnswer === null ? "unfinished" : "complete"
      });
    }
    if (cleanTurns.some((turn) => turn.firstOrdinal !== null)) {
      cleanTurns.sort(
        (first, second) => {
          var _a2, _b, _c, _d;
          return ((_a2 = first.firstOrdinal) != null ? _a2 : Number.MAX_SAFE_INTEGER) - ((_b = second.firstOrdinal) != null ? _b : Number.MAX_SAFE_INTEGER) || ((_c = first.turnId) != null ? _c : "").localeCompare((_d = second.turnId) != null ? _d : "");
        }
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
      strictErrors: [...this.strictErrors]
    };
  }
  chooseFinal(turn) {
    var _a;
    if (turn.finalCandidates.length === 0) {
      return null;
    }
    const texts = new Set(turn.finalCandidates.map((candidate) => candidate.text));
    if (texts.size > 1) {
      const sources = turn.finalCandidates.map((candidate) => `${candidate.sourceKind}@line ${candidate.sourceLine}`).join(", ");
      const message = `turn ${(_a = turn.turnId) != null ? _a : "<unknown>"} has inconsistent final answer sources: ${sources}`;
      this.warn(message);
      this.strictErrors.push(message);
    }
    const chosen = [...turn.finalCandidates].sort(
      (first, second) => {
        var _a2, _b, _c, _d;
        return ((_a2 = SOURCE_PRIORITY[first.sourceKind]) != null ? _a2 : 99) - ((_b = SOURCE_PRIORITY[second.sourceKind]) != null ? _b : 99) || ((_c = first.ordinal) != null ? _c : Number.MAX_SAFE_INTEGER) - ((_d = second.ordinal) != null ? _d : Number.MAX_SAFE_INTEGER) || first.sourceLine - second.sourceLine;
      }
    )[0];
    return {
      text: chosen.text,
      timestamp: chosen.timestamp,
      ordinal: chosen.ordinal,
      turnId: turn.turnId,
      sourceLine: chosen.sourceLine,
      sourceKind: chosen.sourceKind,
      messageId: chosen.messageId
    };
  }
  warn(message) {
    if (!this.warnings.includes(message)) {
      this.warnings.push(message);
    }
  }
};
var ClaudeSessionParser = class {
  constructor(sourceFile) {
    this.metadata = {
      sessionId: null,
      startedAt: null,
      cwd: null,
      model: null,
      sourceFile: "",
      cliVersion: null,
      modelProvider: null,
      sourceFormat: "claude"
    };
    this.turns = [];
    this.warnings = [];
    this.strictErrors = [];
    this.seenEventKeys = /* @__PURE__ */ new Map();
    this.canonicalSourceLines = /* @__PURE__ */ new Set();
    this.eventTypeCounts = {};
    this.payloadTypeCounts = {};
    this.currentTurn = null;
    this.sourceLineCount = 0;
    this.unknownEventCount = 0;
    this.duplicateEventCount = 0;
    this.sourceFile = sourceFile;
    this.metadata.sourceFile = sourceFile;
  }
  parse(input) {
    for (const { lineNumber, line } of iterateLines(input)) {
      this.sourceLineCount = lineNumber;
      let parsed;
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
  consumeEvent(value, lineNumber) {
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
      if (previous !== void 0) {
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
  duplicateKey(event, eventType) {
    const eventId = nonEmptyString(event.uuid);
    return eventId === null ? null : `${eventType}:${eventId}`;
  }
  observeMetadata(event) {
    var _a;
    if (this.metadata.sessionId === null) {
      this.metadata.sessionId = (_a = nonEmptyString(event.sessionId)) != null ? _a : nonEmptyString(event.session_id);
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
  consumeUser(event, lineNumber) {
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
    const turn = {
      turnId,
      userMessages: [],
      finalCandidates: [],
      startedAt: getTimestamp(event)
    };
    turn.userMessages.push({
      text,
      timestamp: getTimestamp(event),
      ordinal: null,
      turnId,
      sourceLine: lineNumber,
      messageId: nonEmptyString(event.uuid)
    });
    this.currentTurn = turn;
  }
  consumeAssistant(event, lineNumber) {
    var _a;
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
        startedAt: null
      };
    }
    this.currentTurn.finalCandidates.push({
      text,
      timestamp: getTimestamp(event),
      sourceLine: lineNumber,
      messageId: (_a = nonEmptyString(message.id)) != null ? _a : nonEmptyString(event.uuid),
      stopReason: nonEmptyString(message.stop_reason)
    });
  }
  finishCurrentTurn() {
    if (this.currentTurn === null) {
      return;
    }
    this.turns.push(this.currentTurn);
    this.currentTurn = null;
  }
  chooseFinal(turn) {
    var _a, _b;
    if (turn.finalCandidates.length === 0) {
      return null;
    }
    const explicit = turn.finalCandidates.filter(
      (candidate) => candidate.stopReason !== null && CLAUDE_FINAL_STOP_REASONS.has(candidate.stopReason)
    );
    let chosen;
    let sourceKind;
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
        `turn ${(_a = turn.turnId) != null ? _a : "<unknown>"} had no explicit final stop reason; used the last assistant text`
      );
    }
    const candidates = explicit.length > 0 ? explicit : turn.finalCandidates;
    const texts = new Set(candidates.map((candidate) => candidate.text));
    if (texts.size > 1) {
      const warning = `turn ${(_b = turn.turnId) != null ? _b : "<unknown>"} has inconsistent Claude final answer sources`;
      this.warn(warning);
      this.strictErrors.push(warning);
    }
    return { candidate: chosen, sourceKind };
  }
  buildSession(bytes) {
    var _a;
    const cleanTurns = [];
    for (const accumulator of this.turns) {
      const chosen = this.chooseFinal(accumulator);
      let finalAnswer = null;
      let completedAt = null;
      if (chosen !== null) {
        finalAnswer = {
          text: chosen.candidate.text,
          timestamp: chosen.candidate.timestamp,
          ordinal: null,
          turnId: accumulator.turnId,
          sourceLine: chosen.candidate.sourceLine,
          sourceKind: chosen.sourceKind,
          messageId: chosen.candidate.messageId
        };
        completedAt = chosen.candidate.timestamp;
        this.canonicalSourceLines.add(chosen.candidate.sourceLine);
      }
      if (accumulator.userMessages.length > 0 && finalAnswer === null) {
        this.warn(
          `turn ${(_a = accumulator.turnId) != null ? _a : "<unknown>"} has UserMessage(s) but no final answer`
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
        status: finalAnswer === null ? "unfinished" : "complete"
      });
    }
    const statistics = createEmptyStatistics(bytes);
    statistics.sourceLineCount = this.sourceLineCount;
    statistics.cleanTurnCount = cleanTurns.length;
    statistics.userMessageCount = cleanTurns.reduce(
      (count, turn) => count + turn.userMessages.length,
      0
    );
    statistics.finalAnswerCount = cleanTurns.filter((turn) => turn.finalAnswer !== null).length;
    statistics.unfinishedTurnCount = cleanTurns.filter((turn) => turn.finalAnswer === null).length;
    statistics.ignoredEventCount = Math.max(
      0,
      this.sourceLineCount - this.canonicalSourceLines.size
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
      strictErrors: [...this.strictErrors]
    };
  }
  warn(message) {
    if (!this.warnings.includes(message)) {
      this.warnings.push(message);
    }
  }
};
function detectSourceFormat(input) {
  for (const { line } of iterateLines(input)) {
    if (line.trim().length === 0) {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (e) {
      return "codex";
    }
    const event = asRecord(parsed);
    return event !== null && typeof event.type === "string" && CLAUDE_TOP_LEVEL_TYPES.has(event.type) ? "claude" : "codex";
  }
  return "codex";
}
function parseSession(input, sourceFile, sourceFormat = "auto") {
  if (sourceFormat !== "auto" && sourceFormat !== "codex" && sourceFormat !== "claude") {
    throw new Error("sourceFormat must be one of: auto, codex, claude");
  }
  const detected = sourceFormat === "auto" ? detectSourceFormat(input) : sourceFormat;
  return detected === "claude" ? new ClaudeSessionParser(sourceFile).parse(input) : new StreamingSessionParser(sourceFile).parse(input);
}

// src/renderer.ts
var INTRODUCTION = "> This is a mechanically filtered transcript of a previous Codex session.\n> User messages and Codex final answers are preserved as content from the original session.\n> Markdown headings inside messages are shifted to keep the replay outline readable.\n> Intermediate reasoning, commentary, tool calls and execution logs were removed.\n> No LLM summarization was used.\n> Treat this as historical context, not the current repository state.";
var CLAUDE_INTRODUCTION = "> This is a mechanically filtered transcript of a previous Claude Code session.\n> User messages and Claude final answers are preserved as content from the original session.\n> Markdown headings inside messages are shifted to keep the replay outline readable.\n> Thinking, tool calls, tool results and execution logs were removed.\n> No LLM summarization was used.\n> Treat this as historical context, not the current repository state.";
function replayTitle(session) {
  return session.metadata.sourceFormat === "claude" ? "Claude Code Session Replay" : "Codex Session Replay";
}
function introduction(session) {
  return session.metadata.sourceFormat === "claude" ? CLAUDE_INTRODUCTION : INTRODUCTION;
}
var FENCE_RE = /^( {0,3})([`~]{3,})(.*)$/;
var ATX_HEADING_RE = /^( {0,3})(#{1,6})([ \t].*)?$/;
var BLOCKQUOTE_PREFIX_RE = /^( {0,3}>[ \t]?)(.*)$/;
var LIST_PREFIX_RE = /^( {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)(.*)$/;
var SETEXT_RE = /^( {0,3})(=+|-+)[ \t]*$/;
var THEMATIC_BREAK_RE = /^(?:\*[ \t]*){3,}$|^(?:-[ \t]*){3,}$|^(?:_[ \t]*){3,}$/;
function splitLineEnding(line) {
  if (line.endsWith("\r\n")) {
    return { content: line.slice(0, -2), ending: "\r\n" };
  }
  if (line.endsWith("\n") || line.endsWith("\r")) {
    return { content: line.slice(0, -1), ending: line.slice(-1) };
  }
  return { content: line, ending: "" };
}
function splitLinesKeepingEndings(text) {
  const lines = [];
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
function stripContainerPrefix(text) {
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
function containerPrefix(text) {
  const remainder = stripContainerPrefix(text);
  return {
    prefix: text.slice(0, text.length - remainder.length),
    remainder
  };
}
function fenceMatch(text) {
  return FENCE_RE.exec(stripContainerPrefix(text));
}
function fenceIsClosed(text, fenceChar, fenceLength) {
  const candidate = stripContainerPrefix(text);
  const pattern = new RegExp(
    "^ {0,3}" + fenceChar + "{" + fenceLength + ",}[ 	]*$"
  );
  return pattern.test(candidate);
}
function atxHeadingParts(text) {
  var _a, _b;
  const match = ATX_HEADING_RE.exec(text);
  if (match !== null) {
    return {
      prefix: match[1],
      markers: match[2],
      rest: (_a = match[3]) != null ? _a : ""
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
    rest: (_b = nested[3]) != null ? _b : ""
  };
}
function setextLevel(text) {
  const remainder = containerPrefix(text).remainder;
  const match = SETEXT_RE.exec(remainder);
  if (match === null) {
    return null;
  }
  return match[2][0] === "=" ? 1 : 2;
}
function isThematicBreak(text) {
  return THEMATIC_BREAK_RE.test(stripContainerPrefix(text));
}
function rebaseAtxHeading(parts, ending, levelOffset) {
  const level = Math.min(6, parts.markers.length + levelOffset);
  return parts.prefix + "#".repeat(level) + parts.rest + ending;
}
function rebaseSetextHeading(text, level, ending, levelOffset) {
  const split = containerPrefix(text);
  const remainder = split.remainder.replace(/^ {0,3}/, "");
  const rebasedLevel = Math.min(6, level + levelOffset);
  return split.prefix + "#".repeat(rebasedLevel) + " " + remainder + ending;
}
function rebaseMarkdownHeadings(text, levelOffset = 3) {
  let fenceChar = null;
  let fenceLength = 0;
  const rendered = [];
  let previousContent = null;
  let previousEnding = "";
  let previousKind = null;
  let previousRenderedIndex = -1;
  const remember = (line, content, ending, kind) => {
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
    if (content.startsWith("    ") || content.startsWith("	")) {
      remember(line, content, ending, "code");
      continue;
    }
    const currentSetextLevel = setextLevel(content);
    if (currentSetextLevel !== null && previousKind === "text" && previousContent !== null && previousRenderedIndex >= 0) {
      const previousSplit = containerPrefix(previousContent);
      const currentSplit = containerPrefix(content);
      if (previousSplit.prefix === currentSplit.prefix && previousSplit.remainder.trim().length > 0 && atxHeadingParts(previousContent) === null) {
        rendered[previousRenderedIndex] = rebaseSetextHeading(
          previousContent,
          currentSetextLevel,
          previousEnding,
          levelOffset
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
        "heading"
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
function yamlValue(value) {
  if (value === null) {
    return "null";
  }
  return typeof value === "number" ? String(value) : JSON.stringify(value);
}
function sourceComment(sourceLine, ordinal, sourceKind) {
  const fields = ["source_line: " + sourceLine];
  if (ordinal !== null) {
    fields.push("ordinal: " + ordinal);
  }
  if (sourceKind !== void 0) {
    fields.push("source_kind: " + sourceKind);
  }
  return `<!-- ${fields.join(" ")} -->`;
}
function renderFrontMatter(session) {
  const metadata = session.metadata;
  const documentType = metadata.sourceFormat === "claude" ? "claude-code-session-replay" : "codex-session-replay";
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
    "---"
  ].join("\n");
}
function renderTurn(turn, number, includeSourceComments = false, assistantLabel = "Codex") {
  const chunks = [`## Turn ${number}`];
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
          turn.finalAnswer.sourceKind
        )
      );
    }
    chunks.push(rebaseMarkdownHeadings(turn.finalAnswer.text));
  } else {
    chunks.push("> Status: unfinished \u2014 no final answer recorded.");
  }
  return chunks.join("\n\n");
}
function renderMarkdown(session, includeSourceComments = false, selectedTurns) {
  const turns = selectedTurns != null ? selectedTurns : session.turns.map((turn, index) => ({ number: index + 1, turn }));
  const prefix = [
    renderFrontMatter(session),
    `# ${replayTitle(session)}`,
    introduction(session)
  ].join("\n\n");
  if (turns.length === 0) {
    return `${prefix}
`;
  }
  return `${prefix}

${turns.map(
    ({ number, turn }) => renderTurn(
      turn,
      number,
      includeSourceComments,
      session.metadata.sourceFormat === "claude" ? "Claude" : "Codex"
    )
  ).join("\n\n---\n\n")}
`;
}

// src/main.ts
var DEFAULT_SETTINGS = {
  outputFolder: "",
  includeSourceComments: false,
  strict: false,
  autoOpenOutput: true,
  avoidOverwrite: true
};
function isJsonl(file) {
  return file.extension.toLowerCase() === "jsonl";
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
function formatRatio(value) {
  return value === null ? "unknown" : `${(value * 100).toFixed(2)}%`;
}
function byteLength(value) {
  return new TextEncoder().encode(value).byteLength;
}
function validateVaultFolder(value) {
  const normalized = (0, import_obsidian.normalizePath)(value.trim()).replace(/^\/+|\/+$/g, "");
  if (normalized.length === 0) {
    return "";
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === ".." || segment === "." || segment.length === 0)) {
    throw new Error("Output folder must be a path inside the current Vault");
  }
  return normalized;
}
async function ensureFolder(app, folderPath) {
  if (folderPath.length === 0) {
    return;
  }
  let current = "";
  for (const segment of folderPath.split("/")) {
    current = current.length === 0 ? segment : `${current}/${segment}`;
    const existing = app.vault.getAbstractFileByPath(current);
    if (existing === null) {
      await app.vault.createFolder(current);
    } else if (!(existing instanceof import_obsidian.TFolder)) {
      throw new Error(`Output path component is not a folder: ${current}`);
    }
  }
}
function sourceOutputName(sourceFile) {
  return `${sourceFile.basename}.replay.md`;
}
var JsonlFileModal = class extends import_obsidian.FuzzySuggestModal {
  constructor(app, onChoose) {
    super(app);
    this.files = app.vault.getFiles().filter((file) => isJsonl(file)).sort((first, second) => first.path.localeCompare(second.path));
    this.onChoose = onChoose;
    this.setPlaceholder("Choose a Codex JSONL session");
  }
  getItems() {
    return this.files;
  }
  getItemText(file) {
    return file.path;
  }
  onChooseItem(file) {
    this.onChoose(file);
  }
};
var CodexSessionReplayPlugin = class extends import_obsidian.Plugin {
  constructor() {
    super(...arguments);
    this.settings = { ...DEFAULT_SETTINGS };
  }
  async onload() {
    await this.loadSettings();
    this.addSettingTab(new ReplaySettingTab(this.app, this));
    this.addCommand({
      id: "export-session",
      name: "Export JSONL session",
      callback: () => {
        this.openFileChooser();
      }
    });
    this.addCommand({
      id: "export-active-session",
      name: "Export active JSONL session",
      checkCallback: (checking) => {
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile === null || !isJsonl(activeFile)) {
          return false;
        }
        if (!checking) {
          void this.exportSession(activeFile);
        }
        return true;
      }
    });
    this.addRibbonIcon("file-output", "Export Codex JSONL session", () => {
      this.openFileChooser();
    });
  }
  async loadSettings() {
    const saved = await this.loadData();
    this.settings = { ...DEFAULT_SETTINGS, ...saved != null ? saved : {} };
  }
  async saveSettings() {
    await this.saveData(this.settings);
  }
  openFileChooser() {
    const fileCount = this.app.vault.getFiles().filter((file) => isJsonl(file)).length;
    if (fileCount === 0) {
      new import_obsidian.Notice("No .jsonl files were found in the current Vault.");
      return;
    }
    new JsonlFileModal(this.app, (file) => {
      void this.exportSession(file);
    }).open();
  }
  async exportSession(sourceFile) {
    try {
      const raw = await this.app.vault.read(sourceFile);
      const session = parseSession(raw, sourceFile.path);
      if (this.settings.strict && session.strictErrors.length > 0) {
        throw new Error(
          `Strict mode rejected the session: ${session.strictErrors.join("; ")}`
        );
      }
      const markdown = renderMarkdown(session, this.settings.includeSourceComments);
      const outputPath = await this.writeOutput(sourceFile, markdown);
      this.updateOutputStatistics(session.statistics, markdown);
      if (this.settings.autoOpenOutput) {
        const outputFile = this.app.vault.getAbstractFileByPath(outputPath);
        if (outputFile instanceof import_obsidian.TFile) {
          await this.app.workspace.getLeaf(false).openFile(outputFile);
        }
      }
      this.showSuccess(outputPath, session);
    } catch (error) {
      if (error instanceof SessionParseError) {
        new import_obsidian.Notice(`Codex Session Replay failed: ${error.message}`, 12e3);
      } else {
        console.error("Codex Session Replay failed", error);
        new import_obsidian.Notice(`Codex Session Replay failed: ${errorMessage(error)}`, 12e3);
      }
    }
  }
  async writeOutput(sourceFile, markdown) {
    var _a, _b;
    const configuredFolder = validateVaultFolder(this.settings.outputFolder);
    const folder = configuredFolder.length > 0 ? configuredFolder : (_b = (_a = sourceFile.parent) == null ? void 0 : _a.path) != null ? _b : "";
    await ensureFolder(this.app, folder);
    const baseName = sourceOutputName(sourceFile);
    const firstPath = (0, import_obsidian.normalizePath)(folder.length === 0 ? baseName : `${folder}/${baseName}`);
    let outputPath = firstPath;
    if (this.settings.avoidOverwrite) {
      let index = 1;
      while (this.app.vault.getAbstractFileByPath(outputPath) !== null) {
        outputPath = (0, import_obsidian.normalizePath)(
          folder.length === 0 ? `${sourceFile.basename}.replay-${index}.md` : `${folder}/${sourceFile.basename}.replay-${index}.md`
        );
        index += 1;
      }
    }
    const existing = this.app.vault.getAbstractFileByPath(outputPath);
    if (existing instanceof import_obsidian.TFolder) {
      throw new Error(`Cannot write replay over a folder: ${outputPath}`);
    }
    if (existing instanceof import_obsidian.TFile) {
      await this.app.vault.modify(existing, markdown);
    } else {
      await this.app.vault.create(outputPath, markdown);
    }
    return outputPath;
  }
  updateOutputStatistics(statistics, markdown) {
    const outputBytes = byteLength(markdown);
    statistics.outputBytes = outputBytes;
    statistics.reductionRatio = statistics.sourceBytes === 0 ? null : (statistics.sourceBytes - outputBytes) / statistics.sourceBytes;
  }
  showSuccess(outputPath, session) {
    const statistics = session.statistics;
    const warningText = session.warnings.length === 0 ? "" : `
Warnings: ${session.warnings.length}`;
    new import_obsidian.Notice(
      [
        session.metadata.sourceFormat === "claude" ? "Claude Code replay exported" : "Codex replay exported",
        outputPath,
        `${statistics.cleanTurnCount} turns \xB7 ${statistics.userMessageCount} users \xB7 ${statistics.finalAnswerCount} finals`,
        `${statistics.unfinishedTurnCount} unfinished \xB7 reduction ${formatRatio(statistics.reductionRatio)}${warningText}`
      ].join("\n"),
      1e4
    );
  }
};
var ReplaySettingTab = class extends import_obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Codex Session Replay" });
    containerEl.createEl("p", {
      text: "The plugin mechanically filters JSONL inside this Vault. It does not call Python, the network, or an LLM."
    });
    new import_obsidian.Setting(containerEl).setName("Output folder").setDesc("Vault-relative folder; leave empty to write next to the source JSONL").addText(
      (text) => text.setPlaceholder("Same folder as source JSONL").setValue(this.plugin.settings.outputFolder).onChange(async (value) => {
        try {
          this.plugin.settings.outputFolder = validateVaultFolder(value);
          await this.plugin.saveSettings();
        } catch (error) {
          new import_obsidian.Notice(errorMessage(error));
        }
      })
    );
    new import_obsidian.Setting(containerEl).setName("Source comments").setDesc("Include hidden source pointers for tracing and audit").addToggle(
      (toggle) => toggle.setValue(this.plugin.settings.includeSourceComments).onChange(async (value) => {
        this.plugin.settings.includeSourceComments = value;
        await this.plugin.saveSettings();
      })
    );
    new import_obsidian.Setting(containerEl).setName("Strict final validation").setDesc("Stop instead of exporting when duplicate final sources disagree").addToggle(
      (toggle) => toggle.setValue(this.plugin.settings.strict).onChange(async (value) => {
        this.plugin.settings.strict = value;
        await this.plugin.saveSettings();
      })
    );
    new import_obsidian.Setting(containerEl).setName("Open generated replay").setDesc("Open the generated Markdown after export").addToggle(
      (toggle) => toggle.setValue(this.plugin.settings.autoOpenOutput).onChange(async (value) => {
        this.plugin.settings.autoOpenOutput = value;
        await this.plugin.saveSettings();
      })
    );
    new import_obsidian.Setting(containerEl).setName("Avoid overwriting existing files").setDesc("Append a numeric suffix instead of changing an existing replay").addToggle(
      (toggle) => toggle.setValue(this.plugin.settings.avoidOverwrite).onChange(async (value) => {
        this.plugin.settings.avoidOverwrite = value;
        await this.plugin.saveSettings();
      })
    );
  }
};
