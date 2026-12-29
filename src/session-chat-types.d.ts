export interface SessionChatMessage {
  role: "user" | "assistant";
  text: string;
}
export interface SessionActivity {
  /** Index of the next message, so consecutive actions can be grouped in place. */
  before: number;
  label: string;
  detail?: string;
  state?: "running" | "done" | "failed";
}
export interface SessionChatTurn {
  id: string;
  messages: SessionChatMessage[];
  activities?: SessionActivity[];
  partialAnswer?: boolean;
  status?: string;
}
export interface SessionChatThread {
  id: string;
  title: string;
  updatedAt?: number;
}
interface SessionChatContext {
  paneId: string;
  contextId: string;
  checkedAt: number;
  homes: Array<{ id: string; label: string }>;
}
export type SessionChatResponse = SessionChatContext & (
  | { kind: "unmatched"; reason: string; homeId?: string }
  | { kind: "choices"; homeId: string; choices: SessionChatThread[]; hasMore: boolean; nextCursor: string | null }
  | { kind: "conversation"; homeId: string; thread: SessionChatThread; source: "foreground" | "selected";
      turns: SessionChatTurn[]; nextCursor: string | null }
);

export type SessionLiveState = "ready" | "running" | "approval" | "question" | "draft" | "unknown" | "unavailable";
export interface SessionLiveFrame {
  paneId: string;
  /** Tied to the actual pane and foreground process, independent of stored threads. */
  target: string;
  revision: string;
  controlId: string;
  state: SessionLiveState;
  capturedAt: number;
  prompt?: string;
  turns?: SessionChatTurn[];
  terminal?: string;
}

export type SessionChatAction = "send" | "interrupt" | "previous" | "next" | "confirm" | "cancel";

export interface SessionTerminalPreview {
  paneId: string;
  capturedAt: number;
  text: string;
  truncated: boolean;
}
