import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ChatMessage, ProviderId } from "../providers/types.js";

export const SESSION_SCHEMA_VERSION = 1;
export const DEFAULT_SESSION_TITLE = "New conversation";
const MAX_TITLE_LENGTH = 60;
const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export type SessionErrorCode =
  | "INVALID_ID"
  | "NOT_FOUND"
  | "CORRUPTED"
  | "INCOMPATIBLE_SCHEMA"
  | "IO_ERROR";

export class SessionStoreError extends Error {
  constructor(
    readonly code: SessionErrorCode,
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "SessionStoreError";
  }
}

export interface SessionMetadata {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  provider?: ProviderId;
  model?: string;
  workspaceRoot?: string;
}

export interface StoredSession extends SessionMetadata {
  schemaVersion: typeof SESSION_SCHEMA_VERSION;
  messages: ChatMessage[];
}

export interface SessionSummary extends SessionMetadata {
  schemaVersion: typeof SESSION_SCHEMA_VERSION;
  messageCount: number;
}

export interface SkippedSession {
  id: string;
  reason: string;
  code: SessionErrorCode;
}

export interface SessionListResult {
  sessions: SessionSummary[];
  skipped: SkippedSession[];
}

export interface SessionStoreOptions {
  directory?: string;
  secrets?: readonly string[];
}

const isoDateSchema = z.string().refine(
  (value) => !Number.isNaN(Date.parse(value)),
  "Expected a valid ISO timestamp.",
);

const providerIdSchema = z.enum(["gemini", "groq"]);

const toolCallSchema = z.object({
  id: z.string().min(1),
  providerCallId: z.string().min(1).optional(),
  providerMetadata: z.unknown().optional(),
  name: z.string(),
  arguments: z.unknown(),
  argumentError: z.string().optional(),
  rawArguments: z.string().optional(),
}).strict();

const chatMessageSchema: z.ZodType<ChatMessage> = z.union([
  z.object({
    role: z.literal("system"),
    content: z.string(),
  }).strict(),
  z.object({
    role: z.literal("user"),
    content: z.string(),
  }).strict(),
  z.object({
    role: z.literal("assistant"),
    content: z.string(),
    toolCalls: z.array(toolCallSchema).optional(),
  }).strict(),
  z.object({
    role: z.literal("tool"),
    toolCallId: z.string().min(1),
    providerCallId: z.string().min(1).optional(),
    name: z.string(),
    content: z.string(),
  }).strict(),
]);

const storedSessionSchema = z.object({
  schemaVersion: z.literal(SESSION_SCHEMA_VERSION),
  id: z.string().regex(SESSION_ID_PATTERN, "Session ID contains invalid characters."),
  title: z.string().min(1).max(200),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  provider: providerIdSchema.optional(),
  model: z.string().min(1).max(200).optional(),
  workspaceRoot: z.string().min(1).max(4096).optional(),
  messages: z.array(chatMessageSchema),
}).strict();

export function defaultSessionsDirectory(): string {
  const override = process.env.FORGE_SESSIONS_DIR?.trim();
  return override || join(homedir(), ".forge", "sessions");
}

export function generateSessionId(): string {
  return randomUUID();
}

export function isValidSessionId(id: string): boolean {
  return SESSION_ID_PATTERN.test(id);
}

export function deriveSessionTitle(messages: readonly ChatMessage[]): string {
  const firstUser = messages.find((message) => message.role === "user" && message.content.trim().length > 0);
  if (!firstUser) return DEFAULT_SESSION_TITLE;
  const collapsed = firstUser.content.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_TITLE_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_TITLE_LENGTH - 3).trimEnd()}...`;
}

/**
 * Validate raw parsed JSON into a StoredSession, rejecting incompatible schema
 * versions, malformed structures, mismatched IDs, and broken tool-call pairs.
 */
export function validateStoredSession(raw: unknown, expectedId?: string): StoredSession {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new SessionStoreError("CORRUPTED", "Session file must contain a JSON object.");
  }

  const record = raw as Record<string, unknown>;
  if (!("schemaVersion" in record) || typeof record.schemaVersion !== "number" || !Number.isInteger(record.schemaVersion)) {
    throw new SessionStoreError("INCOMPATIBLE_SCHEMA", "Session file is missing a valid schemaVersion.");
  }
  if (record.schemaVersion !== SESSION_SCHEMA_VERSION) {
    throw new SessionStoreError(
      "INCOMPATIBLE_SCHEMA",
      `Unsupported session schema version ${record.schemaVersion} (expected ${SESSION_SCHEMA_VERSION}).`,
    );
  }

  const parsed = storedSessionSchema.safeParse(raw);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const path = firstIssue?.path.length ? ` at "${firstIssue.path.join(".")}"` : "";
    throw new SessionStoreError(
      "CORRUPTED",
      `Session data is invalid${path}: ${firstIssue?.message ?? "validation failed"}.`,
    );
  }

  const session = parsed.data as StoredSession;
  if (expectedId !== undefined && session.id !== expectedId) {
    throw new SessionStoreError(
      "CORRUPTED",
      `Session file ID "${session.id}" does not match expected ID "${expectedId}".`,
    );
  }

  validateToolCallIntegrity(session.messages);
  return structuredClone(session);
}

function validateToolCallIntegrity(messages: readonly ChatMessage[]): void {
  const pending = new Map<string, { name: string; providerCallId?: string }>();
  const seenCallIds = new Set<string>();

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];

    if (message.role === "assistant" && message.toolCalls?.length) {
      if (pending.size > 0) {
        throw new SessionStoreError(
          "CORRUPTED",
          `Message ${index} starts new tool calls while previous tool calls are unresolved.`,
        );
      }
      for (const call of message.toolCalls) {
        if (seenCallIds.has(call.id)) {
          throw new SessionStoreError("CORRUPTED", `Duplicate tool call ID "${call.id}" at message ${index}.`);
        }
        seenCallIds.add(call.id);
        pending.set(call.id, {
          name: call.name,
          ...(call.providerCallId ? { providerCallId: call.providerCallId } : {}),
        });
      }
      continue;
    }

    if (message.role === "tool") {
      const expected = pending.get(message.toolCallId);
      if (!expected) {
        throw new SessionStoreError(
          "CORRUPTED",
          `Tool result at message ${index} references unknown or already resolved toolCallId "${message.toolCallId}".`,
        );
      }
      if (expected.name !== message.name) {
        throw new SessionStoreError(
          "CORRUPTED",
          `Tool result at message ${index} has name "${message.name}", expected "${expected.name}".`,
        );
      }
      if (
        expected.providerCallId !== undefined &&
        message.providerCallId !== undefined &&
        expected.providerCallId !== message.providerCallId
      ) {
        throw new SessionStoreError(
          "CORRUPTED",
          `Tool result at message ${index} has mismatched providerCallId.`,
        );
      }
      pending.delete(message.toolCallId);
      continue;
    }

    if (pending.size > 0) {
      throw new SessionStoreError(
        "CORRUPTED",
        `Message ${index} (${message.role}) appears before pending tool calls received results.`,
      );
    }
  }

  if (pending.size > 0) {
    const unresolved = [...pending.keys()].join(", ");
    throw new SessionStoreError(
      "CORRUPTED",
      `Session contains unresolved tool call(s): ${unresolved}.`,
    );
  }
}

export class SessionStore {
  readonly directory: string;
  private readonly secrets: readonly string[];
  private readonly writeQueues = new Map<string, Promise<void>>();

  constructor(options: SessionStoreOptions = {}) {
    this.directory = options.directory ?? defaultSessionsDirectory();
    this.secrets = (options.secrets ?? []).filter((secret) => secret.length > 0);
  }

  async save(session: StoredSession): Promise<void> {
    assertValidSessionId(session.id);

    const previous = this.writeQueues.get(session.id) ?? Promise.resolve();
    const task = previous
      .catch(() => undefined)
      .then(() => this.writeSessionAtomically(session));
    this.writeQueues.set(session.id, task);

    try {
      await task;
    } finally {
      if (this.writeQueues.get(session.id) === task) {
        this.writeQueues.delete(session.id);
      }
    }
  }

  async load(id: string): Promise<StoredSession> {
    assertValidSessionId(id);
    const targetPath = this.sessionPath(id);
    await this.assertDirectorySafe();
    await assertNotSymlink(targetPath);

    let rawText: string;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(targetPath, "r");
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new SessionStoreError("CORRUPTED", `Session "${id}" is not a regular file.`);
      }
      rawText = await handle.readFile({ encoding: "utf8" });
    } catch (error) {
      if (error instanceof SessionStoreError) throw error;
      if (isMissingPath(error)) {
        throw new SessionStoreError("NOT_FOUND", `Session "${id}" was not found.`, error);
      }
      throw new SessionStoreError("IO_ERROR", `Failed to read session "${id}".`, error);
    } finally {
      await handle?.close().catch(() => undefined);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      throw new SessionStoreError("CORRUPTED", `Session "${id}" contains invalid JSON.`, error);
    }

    return validateStoredSession(parsed, id);
  }

  async resolveId(query: string): Promise<string> {
    const trimmed = query.trim();
    if (!trimmed) {
      throw new SessionStoreError("INVALID_ID", "A session ID is required.");
    }
    if (!isValidSessionId(trimmed)) {
      throw new SessionStoreError("INVALID_ID", `Invalid session ID "${trimmed}".`);
    }

    // Exact match takes precedence.
    if (await this.exists(trimmed)) return trimmed;

    // Allow unambiguous prefix matching for convenience with UUID session IDs.
    if (trimmed.length >= 4) {
      const { sessions } = await this.list();
      const matches = sessions.filter((session) => session.id.startsWith(trimmed));
      if (matches.length === 1) return matches[0].id;
      if (matches.length > 1) {
        throw new SessionStoreError(
          "INVALID_ID",
          `Session prefix "${trimmed}" is ambiguous (${matches.length} matches). Provide more characters.`,
        );
      }
    }

    throw new SessionStoreError("NOT_FOUND", `Session "${trimmed}" was not found.`);
  }

  async exists(id: string): Promise<boolean> {
    if (!isValidSessionId(id)) return false;
    try {
      const info = await lstat(this.sessionPath(id));
      return info.isFile() && !info.isSymbolicLink();
    } catch {
      return false;
    }
  }

  async list(): Promise<SessionListResult> {
    let entries: string[];
    try {
      await this.assertDirectorySafe();
      entries = await readdir(this.directory);
    } catch (error) {
      if (isMissingPath(error)) return { sessions: [], skipped: [] };
      if (error instanceof SessionStoreError) throw error;
      throw new SessionStoreError("IO_ERROR", "Failed to list saved sessions.", error);
    }

    const sessions: SessionSummary[] = [];
    const skipped: SkippedSession[] = [];

    for (const entry of entries) {
      if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
      const id = entry.slice(0, -".json".length);
      if (!isValidSessionId(id)) {
        skipped.push({ id, code: "INVALID_ID", reason: "Filename is not a valid session ID." });
        continue;
      }

      try {
        const stored = await this.load(id);
        sessions.push({
          schemaVersion: stored.schemaVersion,
          id: stored.id,
          title: stored.title,
          createdAt: stored.createdAt,
          updatedAt: stored.updatedAt,
          ...(stored.provider ? { provider: stored.provider } : {}),
          ...(stored.model ? { model: stored.model } : {}),
          ...(stored.workspaceRoot ? { workspaceRoot: stored.workspaceRoot } : {}),
          messageCount: stored.messages.filter((message) => message.role !== "system").length,
        });
      } catch (error) {
        if (error instanceof SessionStoreError) {
          skipped.push({ id, code: error.code, reason: error.message });
        } else {
          skipped.push({ id, code: "IO_ERROR", reason: "Could not read session file." });
        }
      }
    }

    sessions.sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
    return { sessions, skipped };
  }

  private sessionPath(id: string): string {
    return join(this.directory, `${id}.json`);
  }

  private async ensureDirectory(): Promise<void> {
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new SessionStoreError("IO_ERROR", "Failed to create session storage directory.", error);
    }
    await this.assertDirectorySafe();
  }

  private async assertDirectorySafe(): Promise<void> {
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(this.directory);
    } catch (error) {
      if (isMissingPath(error)) throw error;
      throw new SessionStoreError("IO_ERROR", "Failed to inspect session storage directory.", error);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new SessionStoreError("IO_ERROR", "Session storage path must be a regular directory (not a symlink).");
    }
  }

  private async writeSessionAtomically(session: StoredSession): Promise<void> {
    // Allow-list fields explicitly so arbitrary metadata/env values can never be persisted.
    const sanitized: StoredSession = {
      schemaVersion: SESSION_SCHEMA_VERSION,
      id: session.id,
      title: this.redactString(session.title),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      ...(session.provider ? { provider: session.provider } : {}),
      ...(session.model ? { model: this.redactString(session.model) } : {}),
      ...(session.workspaceRoot ? { workspaceRoot: session.workspaceRoot } : {}),
      messages: this.redactMessages(session.messages),
    };

    const validated = validateStoredSession(sanitized, session.id);
    const payload = `${JSON.stringify(validated, null, 2)}\n`;

    await this.ensureDirectory();
    const targetPath = this.sessionPath(validated.id);
    await assertNotSymlink(targetPath);

    const tempPath = join(this.directory, `.${validated.id}.${randomUUID()}.tmp`);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(tempPath, "wx", 0o600);
      await handle.writeFile(payload, { encoding: "utf8" });
      await handle.sync();
      await handle.close();
      handle = undefined;

      await assertNotSymlink(targetPath);
      await rename(tempPath, targetPath);
    } catch (error) {
      if (error instanceof SessionStoreError) throw error;
      throw new SessionStoreError("IO_ERROR", `Failed to save session "${validated.id}".`, error);
    } finally {
      await handle?.close().catch(() => undefined);
      await unlink(tempPath).catch(() => undefined);
    }
  }

  private redactString(text: string): string {
    let result = text;
    for (const secret of this.secrets) {
      result = result.split(secret).join("[redacted]");
    }
    return result;
  }

  private redactValue(value: unknown): unknown {
    if (this.secrets.length === 0) return value;
    if (typeof value === "string") return this.redactString(value);
    if (Array.isArray(value)) return value.map((item) => this.redactValue(item));
    if (typeof value === "object" && value !== null) {
      const output: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        output[key] = this.redactValue(entry);
      }
      return output;
    }
    return value;
  }

  private redactMessages(messages: readonly ChatMessage[]): ChatMessage[] {
    if (this.secrets.length === 0) return structuredClone([...messages]);
    return messages.map((message): ChatMessage => {
      if (message.role === "system" || message.role === "user") {
        return { role: message.role, content: this.redactString(message.content) };
      }
      if (message.role === "tool") {
        return {
          role: "tool",
          toolCallId: message.toolCallId,
          ...(message.providerCallId ? { providerCallId: message.providerCallId } : {}),
          name: message.name,
          content: this.redactString(message.content),
        };
      }
      if (message.role === "assistant") {
        return {
          role: "assistant",
          content: this.redactString(message.content),
          ...(message.toolCalls
            ? {
                toolCalls: message.toolCalls.map((call) => ({
                  ...call,
                  arguments: this.redactValue(call.arguments),
                  ...(call.argumentError ? { argumentError: this.redactString(call.argumentError) } : {}),
                  ...(call.rawArguments ? { rawArguments: this.redactString(call.rawArguments) } : {}),
                })),
              }
            : {}),
        };
      }
      return { role: message.role, content: this.redactString(message.content) };
    });
  }
}

function assertValidSessionId(id: string): void {
  if (!isValidSessionId(id)) {
    throw new SessionStoreError("INVALID_ID", `Invalid session ID "${id}".`);
  }
}

async function assertNotSymlink(targetPath: string): Promise<void> {
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink()) {
      throw new SessionStoreError("IO_ERROR", "Refusing to access a symbolic link in session storage.");
    }
  } catch (error) {
    if (isMissingPath(error)) return;
    if (error instanceof SessionStoreError) throw error;
    throw new SessionStoreError("IO_ERROR", "Failed to inspect session file.", error);
  }
}

function isMissingPath(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
