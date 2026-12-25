import { describe, expect, it } from "vitest";
import { ConversationSession } from "../src/conversation/session.js";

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
});
