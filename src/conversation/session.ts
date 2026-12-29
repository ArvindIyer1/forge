import type { ChatMessage, ProviderId } from "../providers/types.js";
import {
  DEFAULT_SESSION_TITLE,
  MAX_SESSION_TITLE_LENGTH,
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

export interface ConversationSessionRestoreOptions {
  defaultSystemPrompt?: string;
}

export interface SessionCheckpoint {
  readonly length: number;
  readonly title: string;
  readonly updatedAt: string;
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

  static fromStored(
    stored: StoredSession,
    options: ConversationSessionRestoreOptions = {},
  ): ConversationSession {
    const session = new ConversationSession({
      id: stored.id,
      title: stored.title,
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
      provider: stored.provider,
      model: stored.model,
      workspaceRoot: stored.workspaceRoot,
    });
    const clonedMessages = stored.messages.map((message) => structuredClone(message));
    if (
      options.defaultSystemPrompt !== undefined &&
      !clonedMessages.some((message) => message.role === "system")
    ) {
      session.messages = [
        { role: "system", content: options.defaultSystemPrompt },
        ...clonedMessages,
      ];
    } else {
      session.messages = clonedMessages;
    }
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

  rename(title: string): string {
    const normalized = title.replace(/\s+/g, " ").trim();
    if (!normalized) {
      throw new Error("Session title cannot be empty.");
    }
    if (normalized.length > MAX_SESSION_TITLE_LENGTH) {
      throw new Error(`Session title must be at most ${MAX_SESSION_TITLE_LENGTH} characters.`);
    }
    this.sessionTitle = normalized;
    this.sessionUpdatedAt = this.nextUpdatedAt();
    return this.sessionTitle;
  }

  checkpoint(): SessionCheckpoint {
    return {
      length: this.messages.length,
      title: this.sessionTitle,
      updatedAt: this.sessionUpdatedAt,
    };
  }

  restore(checkpoint: SessionCheckpoint): void {
    this.messages.length = Math.max(0, Math.min(checkpoint.length, this.messages.length));
    this.sessionTitle = checkpoint.title;
    this.sessionUpdatedAt = checkpoint.updatedAt;
  }

  append(message: ChatMessage): void {
    const cloned = structuredClone(message);
    this.messages.push(cloned);
    if (cloned.role === "user" && this.sessionTitle === DEFAULT_SESSION_TITLE) {
      this.sessionTitle = deriveSessionTitle(this.messages);
    }
    this.sessionUpdatedAt = this.nextUpdatedAt();
  }

  truncate(length: number): void {
    this.messages.length = Math.max(0, Math.min(length, this.messages.length));
    if (!this.hasConversationContent()) {
      this.sessionTitle = DEFAULT_SESSION_TITLE;
    }
    this.sessionUpdatedAt = this.nextUpdatedAt();
  }

  clear(): void {
    this.messages = [];
    this.sessionTitle = DEFAULT_SESSION_TITLE;
    this.sessionUpdatedAt = this.nextUpdatedAt();
  }

  toStored(): StoredSession {
    return {
      schemaVersion: SESSION_SCHEMA_VERSION,
      ...this.metadata,
      messages: this.messages.map((message) => structuredClone(message)),
    };
  }

  private nextUpdatedAt(): string {
    const createdMs = Date.parse(this.createdAt);
    const nowMs = Date.now();
    if (Number.isNaN(createdMs) || nowMs >= createdMs) {
      return new Date(nowMs).toISOString();
    }
    return new Date(createdMs).toISOString();
  }
}
