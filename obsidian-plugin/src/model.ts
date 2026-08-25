export const FORMAT_VERSION = 1;

export interface SessionMetadata {
  sessionId: string | null;
  startedAt: string | null;
  cwd: string | null;
  model: string | null;
  sourceFile: string;
  cliVersion: string | null;
  modelProvider: string | null;
  sourceFormat: "codex" | "claude";
}
export interface UserMessage {
  text: string;
  timestamp: string | null;
  ordinal: number | null;
  turnId: string | null;
  sourceLine: number;
  messageId: string | null;
}

export interface FinalAnswer {
  text: string;
  timestamp: string | null;
  ordinal: number | null;
  turnId: string | null;
  sourceLine: number;
  sourceKind: string;
  messageId: string | null;
}

export interface CleanTurn {
  turnId: string | null;
  userMessages: UserMessage[];
  finalAnswer: FinalAnswer | null;
  startedAt: string | null;
  completedAt: string | null;
  firstOrdinal: number | null;
  status: "complete" | "unfinished";
}

export interface SessionStatistics {
  sourceBytes: number;
  sourceLineCount: number;
  cleanTurnCount: number;
  userMessageCount: number;
  finalAnswerCount: number;
  unfinishedTurnCount: number;
  ignoredEventCount: number;
  canonicalSourceLineCount: number;
  duplicateEventCount: number;
  unknownEventCount: number;
  eventTypeCounts: Record<string, number>;
  payloadTypeCounts: Record<string, number>;
  warningsCount: number;
  outputBytes: number | null;
  reductionRatio: number | null;
}

export interface CleanSession {
  metadata: SessionMetadata;
  turns: CleanTurn[];
  statistics: SessionStatistics;
  warnings: string[];
  strictErrors: string[];
}

export function createEmptyStatistics(sourceBytes: number): SessionStatistics {
  return {
    sourceBytes,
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
    reductionRatio: null,
  };
}
