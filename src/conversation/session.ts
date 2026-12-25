import type { ChatMessage, ProviderId } from "../providers/types.js";
import {
  DEFAULT_SESSION_TITLE,
  SESSION_SCHEMA_VERSION,
  deriveSessionTitle,
  generateSessionId,
  type SessionMetadata,
  type StoredSession,
} from "../storage/session-store.js";

export interface ConversationSessionInit {
  id?: string;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  provider?: ProviderId;
  model?: string;
  workspaceRoot?: string;
}

export class ConversationSession {
  readonly id: string;
  readonly createdAt: string;
  private sessionTitle: string;
  private sessionUpdatedAt: string;
  private provider?: ProviderId;
  private model?: string;
  private workspaceRoot?: string;
  private messages: ChatMessage[] = [];

  constructor(init: ConversationSessionInit = {}) {
    const now = new Date().toISOString();
    this.id = init.id ?? generateSessionId();
    this.createdAt = init.createdAt ?? now;
    this.sessionUpdatedAt = init.updatedAt ?? this.createdAt;
    this.sessionTitle = init.title ?? DEFAULT_SESSION_TITLE;
    this.provider = init.provider;
    this.model = init.model;
    this.workspaceRoot = init.workspaceRoot;
  }

  static fromStored(stored: StoredSession): ConversationSession {
    const session = new ConversationSession({
      id: stored.id,
      title: stored.title,
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
      provider: stored.provider,
      model: stored.model,
      workspaceRoot: stored.workspaceRoot,
    });
    session.messages = stored.messages.map((message) => structuredClone(message));
    return session;
  }

  get title(): string {
    return this.sessionTitle;
  }

  get updatedAt(): string {
    return this.sessionUpdatedAt;
  }

  get metadata(): SessionMetadata {
    return {
      id: this.id,
      title: this.sessionTitle,
      createdAt: this.createdAt,
      updatedAt: this.sessionUpdatedAt,
      ...(this.provider ? { provider: this.provider } : {}),
      ...(this.model ? { model: this.model } : {}),
      ...(this.workspaceRoot ? { workspaceRoot: this.workspaceRoot } : {}),
    };
  }

  get history(): readonly ChatMessage[] {
    return this.messages.map((message) => structuredClone(message));
  }

  hasConversationContent(): boolean {
    return this.messages.some((message) => message.role !== "system");
  }

  append(message: ChatMessage): void {
    const cloned = structuredClone(message);
    this.messages.push(cloned);
    if (cloned.role === "user" && this.sessionTitle === DEFAULT_SESSION_TITLE) {
      this.sessionTitle = deriveSessionTitle(this.messages);
    }
    this.sessionUpdatedAt = new Date().toISOString();
  }

  truncate(length: number): void {
    this.messages.length = Math.max(0, Math.min(length, this.messages.length));
    if (!this.hasConversationContent()) {
      this.sessionTitle = DEFAULT_SESSION_TITLE;
    }
    this.sessionUpdatedAt = new Date().toISOString();
  }

  clear(): void {
    this.messages = [];
    this.sessionTitle = DEFAULT_SESSION_TITLE;
    this.sessionUpdatedAt = new Date().toISOString();
  }

  toStored(): StoredSession {
    return {
      schemaVersion: SESSION_SCHEMA_VERSION,
      ...this.metadata,
      messages: this.messages.map((message) => structuredClone(message)),
    };
  }
}
