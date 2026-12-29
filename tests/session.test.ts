import { describe, expect, it } from "vitest";
import { ConversationSession } from "../src/conversation/session.js";
import {
  DEFAULT_SESSION_TITLE,
  MAX_SESSION_TITLE_LENGTH,
  SESSION_SCHEMA_VERSION,
} from "../src/storage/session-store.js";

describe("ConversationSession", () => {
  it("stores structured assistant and tool messages in history", () => {
    const session = new ConversationSession();
    session.append({ role: "user", content: "Find a file" });
    session.append({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-1", name: "list_files", arguments: { path: "." } }],
    });
    session.append({
      role: "tool",
      toolCallId: "call-1",
      name: "list_files",
      content: "{\"ok\":true}",
    });

    expect(session.history.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
    expect(session.history[1]).toMatchObject({ toolCalls: [{ name: "list_files" }] });
  });

  it("can roll back a failed task and clear the conversation", () => {
    const session = new ConversationSession();
    session.append({ role: "user", content: "Earlier task" });
    const checkpoint = session.history.length;
    session.append({ role: "user", content: "Failed task" });

    session.truncate(checkpoint);
    expect(session.history).toEqual([{ role: "user", content: "Earlier task" }]);

    session.clear();
    expect(session.history).toEqual([]);
  });

  it("assigns a unique id, tracks metadata, derives title, and round-trips through toStored/fromStored", () => {
    const first = new ConversationSession({ provider: "gemini", model: "mock", workspaceRoot: "/tmp/ws" });
    const second = new ConversationSession();
    expect(first.id).not.toBe(second.id);
    expect(first.title).toBe("New conversation");
    expect(first.hasConversationContent()).toBe(false);

    first.append({ role: "system", content: "System" });
    expect(first.hasConversationContent()).toBe(false);

    first.append({ role: "user", content: "Fix   the failing parser tests" });
    expect(first.title).toBe("Fix the failing parser tests");
    expect(first.hasConversationContent()).toBe(true);

    const restored = ConversationSession.fromStored(first.toStored());
    expect(restored.metadata).toEqual(first.metadata);
    expect(restored.history).toEqual(first.history);

    // Truncating back to system-only resets the derived title.
    first.truncate(1);
    expect(first.title).toBe("New conversation");
    expect(first.hasConversationContent()).toBe(false);
  });

  it("renames a session while preserving identity, metadata, and history", () => {
    const session = new ConversationSession({
      id: "rename-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:05:00.000Z",
      provider: "groq",
      model: "llama-test",
      workspaceRoot: "/tmp/ws",
    });
    session.append({ role: "system", content: "sys" });
    session.append({ role: "user", content: "Original message" });

    const renamed = session.rename("  Custom\n\tTitle  ");
    expect(renamed).toBe("Custom Title");
    expect(session.id).toBe("rename-1");
    expect(session.title).toBe("Custom Title");
    expect(session.metadata).toMatchObject({
      id: "rename-1",
      title: "Custom Title",
      createdAt: "2026-01-01T00:00:00.000Z",
      provider: "groq",
      model: "llama-test",
      workspaceRoot: "/tmp/ws",
    });
    expect(Date.parse(session.updatedAt)).toBeGreaterThanOrEqual(Date.parse("2026-01-01T00:05:00.000Z"));
    expect(session.history).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "Original message" },
    ]);

    // Subsequent user messages do not overwrite an explicit title.
    session.append({ role: "user", content: "Follow-up message" });
    expect(session.title).toBe("Custom Title");

    // Empty and oversized titles are rejected without mutating state.
    const previousUpdatedAt = session.updatedAt;
    expect(() => session.rename("   \n\t ")).toThrow("Session title cannot be empty.");
    expect(() => session.rename("a".repeat(MAX_SESSION_TITLE_LENGTH + 1))).toThrow(
      `at most ${MAX_SESSION_TITLE_LENGTH} characters`,
    );
    expect(session.title).toBe("Custom Title");
    expect(session.updatedAt).toBe(previousUpdatedAt);
  });

  it("prepends defaultSystemPrompt in fromStored without mutating stored metadata", () => {
    const withoutSystem = {
      schemaVersion: SESSION_SCHEMA_VERSION,
      id: "no-sys",
      title: DEFAULT_SESSION_TITLE,
      createdAt: "2026-01-01T10:00:00.000Z",
      updatedAt: "2026-01-01T10:05:00.000Z",
      provider: "gemini" as const,
      model: "gemini-test",
      workspaceRoot: "/tmp/repo",
      messages: [
        { role: "user" as const, content: "Hello world" },
        { role: "assistant" as const, content: "Hi!" },
      ],
    };

    const restored = ConversationSession.fromStored(withoutSystem, {
      defaultSystemPrompt: "Default prompt",
    });
    expect(restored.metadata).toEqual({
      id: "no-sys",
      title: DEFAULT_SESSION_TITLE,
      createdAt: "2026-01-01T10:00:00.000Z",
      updatedAt: "2026-01-01T10:05:00.000Z",
      provider: "gemini",
      model: "gemini-test",
      workspaceRoot: "/tmp/repo",
    });
    expect(restored.history[0]).toEqual({ role: "system", content: "Default prompt" });
    expect(restored.history.slice(1)).toEqual(withoutSystem.messages);

    // Existing system message is preserved verbatim.
    const withSystem = {
      ...withoutSystem,
      id: "has-sys",
      messages: [
        { role: "system" as const, content: "Original prompt" },
        ...withoutSystem.messages,
      ],
    };
    const restoredWithSystem = ConversationSession.fromStored(withSystem, {
      defaultSystemPrompt: "Default prompt",
    });
    expect(restoredWithSystem.history).toEqual(withSystem.messages);
  });

  it("restores exact checkpoint state and guards updatedAt against backward clock skew", () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const session = new ConversationSession({
      id: "skew-1",
      createdAt: future,
      updatedAt: future,
    });
    session.append({ role: "system", content: "sys" });
    expect(Date.parse(session.updatedAt)).toBeGreaterThanOrEqual(Date.parse(future));

    session.rename("Planned title");
    const checkpoint = session.checkpoint();
    session.append({ role: "user", content: "Will fail" });
    session.restore(checkpoint);

    expect(session.history).toEqual([{ role: "system", content: "sys" }]);
    expect(session.title).toBe("Planned title");
    expect(session.updatedAt).toBe(checkpoint.updatedAt);
  });
});
