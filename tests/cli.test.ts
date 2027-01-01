import { afterEach, describe, expect, it, vi } from "vitest";
import { PassThrough, Writable } from "node:stream";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../src/agent/agent.js";
import { startTerminalChat } from "../src/cli/chat.js";
import type { ChatMessage, ModelProvider, ProviderEvent } from "../src/providers/types.js";
import {
  DEFAULT_SESSION_TITLE,
  SESSION_SCHEMA_VERSION,
  SessionStore,
  SessionStoreError,
} from "../src/storage/session-store.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { Workspace } from "../src/tools/workspace.js";
import { writeFileTool } from "../src/tools/write-file.js";
import { deleteFileTool } from "../src/tools/delete-file.js";
import { z } from "zod";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function makeWorkspace(): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), "forge-cli-test-"));
  temporaryRoots.push(root);
  return Workspace.create(root);
}

class DeleteThenFinishProvider implements ModelProvider {
  readonly id = "gemini" as const;
  readonly model = "mock-model";
  private turn = 0;

  async *streamTurn(): AsyncGenerator<ProviderEvent> {
    if (this.turn++ === 0) {
      yield {
        type: "turn_complete",
        toolCalls: [{ id: "delete-1", name: "delete_file", arguments: { path: "old.txt" } }],
      };
    } else {
      yield { type: "text_delta", text: "Done." };
      yield { type: "turn_complete", toolCalls: [] };
    }
  }

  formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

class WriteThenFinishProvider implements ModelProvider {
  readonly id = "gemini" as const;
  readonly model = "mock-model";
  private turn = 0;

  constructor(private readonly content = "hello\n") {}

  async *streamTurn(): AsyncGenerator<ProviderEvent> {
    if (this.turn++ === 0) {
      yield {
        type: "turn_complete",
        toolCalls: [{ id: "write-1", name: "write_file", arguments: { path: "new.txt", content: this.content } }],
      };
    } else {
      yield { type: "text_delta", text: "Finished." };
      yield { type: "turn_complete", toolCalls: [] };
    }
  }

  formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

class GitStatusProvider implements ModelProvider {
  readonly id = "gemini" as const;
  readonly model = "mock-model";
  private turn = 0;
  async *streamTurn(): AsyncGenerator<ProviderEvent> {
    if (this.turn++ === 0) yield { type: "turn_complete", toolCalls: [{ id: "status-1", name: "git_status", arguments: {} }] };
    else { yield { type: "text_delta", text: "Done." }; yield { type: "turn_complete", toolCalls: [] }; }
  }
  formatError(error: unknown): string { return error instanceof Error ? error.message : String(error); }
}

class MalformedArgumentsProvider implements ModelProvider {
  readonly id = "groq" as const;
  readonly model = "mock-model";
  private turn = 0;
  async *streamTurn(): AsyncGenerator<ProviderEvent> {
    if (this.turn++ === 0) {
      yield { type: "turn_complete", toolCalls: [{ id: "bad-1", name: "inspect", arguments: null, argumentError: "Tool arguments were not valid JSON.", rawArguments: "{bad" }] };
    } else {
      yield { type: "text_delta", text: "Recovered." };
      yield { type: "turn_complete", toolCalls: [] };
    }
  }
  formatError(error: unknown): string { return error instanceof Error ? error.message : String(error); }
}

class CaptureOutput extends Writable {
  text = "";
  _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.text += chunk.toString();
    this.emit("captured");
    callback();
  }
}

async function waitForOutput(output: CaptureOutput, text: string): Promise<void> {
  if (output.text.includes(text)) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      output.off("captured", onCaptured);
      reject(new Error(`Timed out waiting for terminal output: ${text}`));
    }, 2000);
    const onCaptured = () => {
      if (!output.text.includes(text)) return;
      clearTimeout(timeout);
      output.off("captured", onCaptured);
      resolve();
    };
    output.on("captured", onCaptured);
  });
}

function makeAgent(workspace: Workspace, provider = new WriteThenFinishProvider()): Agent {
  const registry = new ToolRegistry();
  registry.register(writeFileTool);
  return new Agent(provider, registry, { workspace });
}

function makeDeleteAgent(workspace: Workspace, provider = new DeleteThenFinishProvider()): Agent {
  const registry = new ToolRegistry();
  registry.register(deleteFileTool);
  return new Agent(provider, registry, { workspace });
}

describe("terminal file approval", () => {
  it("keeps the interactive session alive after malformed tool arguments", async () => {
    const workspace = await makeWorkspace();
    const registry = new ToolRegistry();
    registry.register({ name: "inspect", description: "Inspect safely.", schema: z.object({}).strict(), execute: () => "ok" });
    const agent = new Agent(new MalformedArgumentsProvider(), registry, { workspace });
    const input = new PassThrough();
    const output = new CaptureOutput();
    const running = startTerminalChat(new MalformedArgumentsProvider(), agent, { input, output });

    input.write("inspect\n");
    await waitForOutput(output, "Recovered.");
    input.write("/exit\n");
    await running;

    expect(output.text).toContain("Recovered.");
    expect(output.text).not.toContain("Groq request failed");
  });

  it("shows a unified diff and requires an explicit A to approve", async () => {
    const workspace = await makeWorkspace();
    const input = new PassThrough();
    const output = new CaptureOutput();
    const running = startTerminalChat(new WriteThenFinishProvider(), makeAgent(workspace), { input, output });

    input.write("create a file\n");
    await waitForOutput(output, "[A]pprove / [R]eject (Enter rejects)");
    expect(output.text).toContain("Proposed create: new.txt");
    expect(output.text).toContain("+hello");
    input.write("a\n/exit\n");
    await running;

    expect(await workspace.readTextFile("new.txt")).toBe("hello\n");
    expect(output.text).toContain("Approved.");
  });

  it("treats Enter as rejection and makes no change", async () => {
    const workspace = await makeWorkspace();
    const input = new PassThrough();
    const output = new CaptureOutput();
    const running = startTerminalChat(new WriteThenFinishProvider(), makeAgent(workspace), { input, output });

    input.write("create a file\n");
    await waitForOutput(output, "[A]pprove / [R]eject (Enter rejects)");
    input.write("\n/exit\n");
    await running;

    await expect(workspace.readTextFile("new.txt")).rejects.toThrow();
    expect(output.text).toContain("Rejected. No file change was made.");
  });

  it("renders file supplied terminal escape codes as harmless text", async () => {
    const workspace = await makeWorkspace();
    const input = new PassThrough();
    const output = new CaptureOutput();
    const provider = new WriteThenFinishProvider("\u001b[31mred\u001b[0m\n");
    const running = startTerminalChat(provider, makeAgent(workspace, provider), { input, output });

    input.write("create a file\n");
    await waitForOutput(output, "[A]pprove / [R]eject (Enter rejects)");
    expect(output.text).toContain("␛[31mred␛[0m");
    expect(output.text).not.toContain("\u001b");
    input.write("r\n/exit\n");
    await running;
  });

  it("cancels a pending approval on Ctrl+C", async () => {
    const workspace = await makeWorkspace();
    const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (enabled: boolean) => PassThrough };
    input.isTTY = true;
    input.setRawMode = () => input;
    const output = new CaptureOutput();
    const agent = makeAgent(workspace);
    const running = startTerminalChat(new WriteThenFinishProvider(), agent, { input, output });

    input.write("create a file\n");
    await waitForOutput(output, "[A]pprove / [R]eject (Enter rejects)");
    input.write("\u0003");
    await running;

    await expect(workspace.readTextFile("new.txt")).rejects.toThrow();
    expect(agent.history).toHaveLength(1);
    expect(output.text).toContain("Turn cancelled.");
  });

  it("shows a deletion proposal and requires explicit A to delete the file", async () => {
    const workspace = await makeWorkspace();
    await writeFile(join(workspace.root, "old.txt"), "goodbye\n");
    const input = new PassThrough();
    const output = new CaptureOutput();
    const running = startTerminalChat(new DeleteThenFinishProvider(), makeDeleteAgent(workspace), { input, output });

    input.write("delete old.txt\n");
    await waitForOutput(output, "[A]pprove / [R]eject (Enter rejects)");
    expect(output.text).toContain("Proposed delete: old.txt");
    expect(output.text).toContain("-goodbye");
    input.write("a\n/exit\n");
    await running;

    await expect(workspace.readTextFile("old.txt")).rejects.toThrow();
    expect(output.text).toContain("Approved.");
  });

  it("leaves the file untouched on deletion rejection, Enter, or Ctrl+C", async () => {
    for (const response of ["r\n", "\n"]) {
      const workspace = await makeWorkspace();
      await writeFile(join(workspace.root, "old.txt"), "keep\n");
      const input = new PassThrough();
      const output = new CaptureOutput();
      const running = startTerminalChat(new DeleteThenFinishProvider(), makeDeleteAgent(workspace), { input, output });

      input.write("delete old.txt\n");
      await waitForOutput(output, "[A]pprove / [R]eject (Enter rejects)");
      input.write(`${response}/exit\n`);
      await running;

      expect(await workspace.readTextFile("old.txt")).toBe("keep\n");
      expect(output.text).toContain("Rejected. No file change was made.");
    }

    const workspace = await makeWorkspace();
    await writeFile(join(workspace.root, "old.txt"), "\u001b[31mkeep\u001b[0m\n");
    const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (enabled: boolean) => PassThrough };
    input.isTTY = true;
    input.setRawMode = () => input;
    const output = new CaptureOutput();
    const agent = makeDeleteAgent(workspace);
    const running = startTerminalChat(new DeleteThenFinishProvider(), agent, { input, output });

    input.write("delete old.txt\n");
    await waitForOutput(output, "[A]pprove / [R]eject (Enter rejects)");
    expect(output.text).toContain("␛[31mkeep␛[0m");
    expect(output.text).not.toContain("\u001b");
    input.write("\u0003");
    await running;

    expect(await workspace.readTextFile("old.txt")).toBe("\u001b[31mkeep\u001b[0m\n");
    expect(agent.history).toHaveLength(1);
    expect(output.text).toContain("Turn cancelled.");
  });

  it("aborts the active task on EOF during approval without making extra provider calls or modifying files", async () => {
    let providerCalls = 0;
    const provider: ModelProvider = {
      id: "gemini",
      model: "mock-model",
      async *streamTurn(): AsyncGenerator<ProviderEvent> {
        providerCalls += 1;
        yield {
          type: "turn_complete",
          toolCalls: [{ id: "write-1", name: "write_file", arguments: { path: "new.txt", content: "hello\n" } }],
        };
      },
      formatError(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
      },
    };

    const workspace = await makeWorkspace();
    const input = new PassThrough();
    const output = new CaptureOutput();
    const agent = makeAgent(workspace, provider);
    const running = startTerminalChat(provider, agent, { input, output });

    input.write("create a file\n");
    await waitForOutput(output, "[A]pprove / [R]eject (Enter rejects)");
    input.end();
    await running;

    expect(providerCalls).toBe(1);
    await expect(workspace.readTextFile("new.txt")).rejects.toThrow();
    expect(agent.history).toHaveLength(1);
    expect(output.text).toContain("Approval prompt closed.");
    expect(output.text).toContain("Turn cancelled.");
    expect(output.text).not.toContain("Rejected. No file change was made.");
    expect(output.text).toContain("Goodbye!");
  });

  it("aborts delete approval on EOF after an invalid answer without deleting the file", async () => {
    let providerCalls = 0;
    const provider: ModelProvider = {
      id: "gemini",
      model: "mock-model",
      async *streamTurn(): AsyncGenerator<ProviderEvent> {
        providerCalls += 1;
        yield {
          type: "turn_complete",
          toolCalls: [{ id: "delete-1", name: "delete_file", arguments: { path: "old.txt" } }],
        };
      },
      formatError(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
      },
    };

    const workspace = await makeWorkspace();
    await writeFile(join(workspace.root, "old.txt"), "keep\n");
    const input = new PassThrough();
    const output = new CaptureOutput();
    const agent = makeDeleteAgent(workspace, provider);
    const running = startTerminalChat(provider, agent, { input, output });

    input.write("delete old.txt\n");
    await waitForOutput(output, "[A]pprove / [R]eject (Enter rejects)");
    input.write("maybe\n");
    await waitForOutput(output, "Enter A to approve or R to reject.");
    input.end();
    await running;

    expect(providerCalls).toBe(1);
    expect(await workspace.readTextFile("old.txt")).toBe("keep\n");
    expect(agent.history).toHaveLength(1);
    expect(output.text).toContain("Approval prompt closed.");
    expect(output.text).toContain("Turn cancelled.");
    expect(output.text).not.toContain("Rejected. No file change was made.");
    expect(output.text).toContain("Goodbye!");
  });
});

describe("terminal Git presentation", () => {
  it("renders a Git result once while retaining the normal assistant response", async () => {
    const workspace = await makeWorkspace();
    const registry = new ToolRegistry();
    registry.register({
      name: "git_status", description: "fixture", schema: z.object({}).strict(),
      execute: async () => ({
        is_repository: true, state: "clean", current_branch: "main", upstream: null,
        detached: false, unborn: false, staged: [], unstaged: [], untracked: [], truncated: false,
      }),
    });
    const provider = new GitStatusProvider();
    const agent = new Agent(provider, registry, { workspace });
    const input = new PassThrough();
    const output = new CaptureOutput();
    const running = startTerminalChat(provider, agent, { input, output });
    input.write("check status\n");
    await waitForOutput(output, "Done.");
    input.write("/exit\n");
    await running;
    expect(output.text.match(/Git status/g)).toHaveLength(1);
    expect(output.text).toContain("State: clean");
    expect(output.text).toContain("Done.");
    expect(agent.history.some((message) => message.role === "tool" && message.content.includes("\"state\":\"clean\""))).toBe(true);
  });
});

class RecordingProvider implements ModelProvider {
  readonly id = "gemini" as const;
  readonly model = "mock-model";
  readonly seenMessages: ChatMessage[][] = [];
  private count = 0;

  constructor(private readonly reply?: string) {}

  async *streamTurn(messages: readonly ChatMessage[]): AsyncGenerator<ProviderEvent> {
    this.seenMessages.push(structuredClone([...messages]));
    this.count += 1;
    yield { type: "text_delta", text: this.reply ?? `Reply ${this.count}.` };
    yield { type: "turn_complete", toolCalls: [] };
  }

  formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

async function makeSessionDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "forge-cli-sessions-"));
  temporaryRoots.push(dir);
  return dir;
}

describe("terminal session management", () => {
  it("saves on /exit, lists with /sessions, and resumes after CLI restart with tool history intact", async () => {
    const workspace = await makeWorkspace();
    const sessionDir = await makeSessionDir();
    const store = new SessionStore({ directory: sessionDir });

    // First CLI run: execute a tool call and exit.
    const registry1 = new ToolRegistry();
    registry1.register({
      name: "git_status",
      description: "fixture",
      schema: z.object({}).strict(),
      execute: async () => ({
        is_repository: true, state: "clean", current_branch: "main", upstream: null,
        detached: false, unborn: false, staged: [], unstaged: [], untracked: [], truncated: false,
      }),
    });
    const provider1 = new GitStatusProvider();
    const agent1 = new Agent(provider1, registry1, { workspace });
    const firstSessionId = agent1.sessionId;
    const input1 = new PassThrough();
    const output1 = new CaptureOutput();
    const run1 = startTerminalChat(provider1, agent1, { input: input1, output: output1, sessionStore: store });

    input1.write("check repo status\n");
    await waitForOutput(output1, "Done.");
    input1.write("/exit\n");
    await run1;

    // Second CLI run (simulated restart) with a fresh Agent and SessionStore.
    const store2 = new SessionStore({ directory: sessionDir });
    const provider2 = new RecordingProvider("Still clean.");
    const agent2 = new Agent(provider2, new ToolRegistry(), { workspace });
    const input2 = new PassThrough();
    const output2 = new CaptureOutput();
    const run2 = startTerminalChat(provider2, agent2, { input: input2, output: output2, sessionStore: store2 });

    // Write a corrupted session file to verify /sessions skips it cleanly.
    await writeFile(join(sessionDir, "corrupted.json"), "{not json");
    await writeFile(
      join(sessionDir, "future.json"),
      JSON.stringify({ schemaVersion: SESSION_SCHEMA_VERSION + 1, id: "future" }),
    );

    input2.write("/sessions\n");
    await waitForOutput(output2, firstSessionId);
    expect(output2.text).toContain("check repo status");
    expect(output2.text).toContain("Skipped 2 invalid or incompatible session file(s)");

    input2.write(`/resume ${firstSessionId.slice(0, 8)}\n`);
    await waitForOutput(output2, `Resumed session ${firstSessionId}`);

    input2.write("remind me what you saw\n");
    await waitForOutput(output2, "Still clean.");
    input2.write("/exit\n");
    await run2;

    // Provider in restarted process received prior user, assistant tool call, and tool result.
    const resumedMessages = provider2.seenMessages[0];
    expect(resumedMessages.some((m) => m.role === "user" && m.content === "check repo status")).toBe(true);
    expect(resumedMessages.some((m) => m.role === "assistant" && m.toolCalls?.[0]?.name === "git_status")).toBe(true);
    expect(resumedMessages.some((m) => m.role === "tool" && m.content.includes("\"state\":\"clean\""))).toBe(true);
  });

  it("handles missing, corrupted, and incompatible /resume targets without losing the active session", async () => {
    const workspace = await makeWorkspace();
    const sessionDir = await makeSessionDir();
    const store = new SessionStore({ directory: sessionDir });
    await writeFile(join(sessionDir, "bad-file.json"), "{broken");
    await writeFile(join(sessionDir, "old-ver.json"), JSON.stringify({ schemaVersion: 0, id: "old-ver" }));

    const provider = new RecordingProvider("Kept context.");
    const agent = new Agent(provider, new ToolRegistry(), { workspace });
    const originalId = agent.sessionId;
    const input = new PassThrough();
    const output = new CaptureOutput();
    const running = startTerminalChat(provider, agent, { input, output, sessionStore: store });

    input.write("hello world\n");
    await waitForOutput(output, "Kept context.");

    input.write("/resume\n");
    await waitForOutput(output, "Usage: /resume <session-id>");

    input.write("/resume missing-id\n");
    await waitForOutput(output, "Could not resume session:");

    input.write("/resume bad-file\n");
    await waitForOutput(output, "invalid JSON");

    input.write("/resume old-ver\n");
    await waitForOutput(output, "Unsupported session schema version");

    expect(agent.sessionId).toBe(originalId);
    expect(agent.history.some((m) => m.role === "user" && m.content === "hello world")).toBe(true);

    input.write("/exit\n");
    await running;
  });

  it("supports /new to isolate sessions and requires confirmation for /clear when non-empty", async () => {
    const workspace = await makeWorkspace();
    const sessionDir = await makeSessionDir();
    const store = new SessionStore({ directory: sessionDir });
    const provider = new RecordingProvider();
    const agent = new Agent(provider, new ToolRegistry(), { workspace });
    const firstId = agent.sessionId;
    const input = new PassThrough();
    const output = new CaptureOutput();
    const running = startTerminalChat(provider, agent, { input, output, sessionStore: store });

    input.write("session one topic\n");
    await waitForOutput(output, "Reply 1.");

    // Cancel /clear with default Enter (no).
    input.write("/clear\n");
    await waitForOutput(output, "Clear the current conversation? [y/N]: ");
    input.write("\n");
    await waitForOutput(output, "Clear cancelled.");
    expect(agent.hasConversationContent()).toBe(true);

    // /new saves the first session and creates an isolated second session.
    input.write("/new\n");
    await waitForOutput(output, "Started new session ");
    const secondId = agent.sessionId;
    expect(secondId).not.toBe(firstId);
    expect(agent.hasConversationContent()).toBe(false);

    // Confirm /clear on a non-empty second session.
    input.write("session two topic\n");
    await waitForOutput(output, "Reply 2.");
    const promptCountBefore = output.text.split("Clear the current conversation? [y/N]: ").length;
    input.write("/clear\n");
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (output.text.split("Clear the current conversation? [y/N]: ").length > promptCountBefore) {
          clearTimeout(timeout);
          output.off("captured", check);
          resolve();
        }
      };
      const timeout = setTimeout(() => {
        output.off("captured", check);
        reject(new Error("Timed out waiting for second /clear confirmation prompt"));
      }, 2000);
      output.on("captured", check);
      check();
    });
    input.write("y\n");
    await waitForOutput(output, "Conversation cleared.");
    expect(agent.hasConversationContent()).toBe(false);

    // First session remains intact on disk.
    const savedFirst = await store.load(firstId);
    expect(savedFirst.title).toBe("session one topic");

    // Second session is overwritten as empty on disk with the same session ID.
    const savedSecond = await store.load(secondId);
    expect(savedSecond.id).toBe(secondId);
    expect(savedSecond.title).toBe(DEFAULT_SESSION_TITLE);
    expect(savedSecond.messages.filter((m) => m.role !== "system")).toEqual([]);

    input.write("/exit\n");
    await running;
  });

  it("supports /rename with validation, immediate persistence, and rollback on save failure", async () => {
    const workspace = await makeWorkspace();
    const sessionDir = await makeSessionDir();
    const store = new SessionStore({ directory: sessionDir });
    const provider = new RecordingProvider("Hello.");
    const agent = new Agent(provider, new ToolRegistry(), { workspace });
    const sessionId = agent.sessionId;
    const input = new PassThrough();
    const output = new CaptureOutput();
    const running = startTerminalChat(provider, agent, { input, output, sessionStore: store });

    input.write("/rename\n");
    await waitForOutput(output, "Usage: /rename <title>");

    input.write(`/rename ${"a".repeat(201)}\n`);
    await waitForOutput(output, "Could not rename session:");

    input.write("first question\n");
    await waitForOutput(output, "Hello.");

    input.write("/rename   Sprint\t42 \u001b[31mplan\u001b[0m  \n");
    await waitForOutput(output, `Renamed session ${sessionId}:`);
    expect(output.text).not.toContain("\u001b");
    expect(output.text).toContain("␛[31mplan␛[0m");

    const renamed = await store.load(sessionId);
    expect(renamed.id).toBe(sessionId);
    expect(renamed.title).toBe("Sprint 42 \u001b[31mplan\u001b[0m");
    expect(renamed.messages.some((m) => m.role === "user" && m.content === "first question")).toBe(true);

    // Simulate persistence failure during /rename: title must roll back consistently.
    const saveSpy = vi
      .spyOn(store, "save")
      .mockRejectedValueOnce(new SessionStoreError("IO_ERROR", "Disk full."));
    input.write("/rename Unsaved title\n");
    await waitForOutput(output, "Could not save renamed session: Disk full.. Title was not changed.");
    saveSpy.mockRestore();

    expect(agent.sessionTitle).toBe("Sprint 42 \u001b[31mplan\u001b[0m");
    expect((await store.load(sessionId)).title).toBe("Sprint 42 \u001b[31mplan\u001b[0m");

    input.write("/exit\n");
    await running;
  });

  it("supports /delete with confirmation, active-session protection, and unreadable file cleanup", async () => {
    const workspace = await makeWorkspace();
    const sessionDir = await makeSessionDir();
    const store = new SessionStore({ directory: sessionDir });
    const now = new Date().toISOString();
    await store.save({
      schemaVersion: SESSION_SCHEMA_VERSION,
      id: "old-session-1234",
      title: "Old task",
      createdAt: now,
      updatedAt: now,
      provider: "gemini",
      model: "mock-model",
      workspaceRoot: workspace.root,
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "old" },
      ],
    });
    await writeFile(join(sessionDir, "corrupt-del.json"), "{broken json");

    const provider = new RecordingProvider("Active reply.");
    const agent = new Agent(provider, new ToolRegistry(), { workspace });
    const activeId = agent.sessionId;
    const input = new PassThrough();
    const output = new CaptureOutput();
    const running = startTerminalChat(provider, agent, { input, output, sessionStore: store });

    input.write("active topic\n");
    await waitForOutput(output, "Active reply.");

    input.write("/delete\n");
    await waitForOutput(output, "Usage: /delete <session-id>");

    input.write("/delete ../escape\n");
    await waitForOutput(output, "Invalid session ID");

    input.write("/delete missing-session\n");
    await waitForOutput(output, "was not found");

    input.write(`/delete ${activeId}\n`);
    await waitForOutput(output, "Cannot delete the currently active session.");
    expect(await store.exists(activeId)).toBe(true);

    // Cancel deletion with Enter.
    input.write("/delete old-session\n");
    await waitForOutput(output, 'Delete session old-session-1234 ("Old task")? [y/N]: ');
    input.write("\n");
    await waitForOutput(output, "Delete cancelled.");
    expect(await store.exists("old-session-1234")).toBe(true);

    // Confirm deletion with y.
    input.write("/delete old-session-1234\n");
    await waitForOutput(output, "Delete cancelled.");
    const deletePrompts = output.text.split("Delete session old-session-1234").length;
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (output.text.split("Delete session old-session-1234").length > deletePrompts) {
          clearTimeout(timeout);
          output.off("captured", check);
          resolve();
        }
      };
      const timeout = setTimeout(() => {
        output.off("captured", check);
        reject(new Error("Timed out waiting for second /delete prompt"));
      }, 2000);
      output.on("captured", check);
      check();
    });
    input.write("y\n");
    await waitForOutput(output, "Deleted session old-session-1234.");
    expect(await store.exists("old-session-1234")).toBe(false);

    // Delete corrupted/unreadable session file by exact ID.
    input.write("/delete corrupt-del\n");
    await waitForOutput(output, "Delete unreadable session corrupt-del");
    input.write("y\n");
    await waitForOutput(output, "Deleted session corrupt-del.");
    expect(await store.exists("corrupt-del")).toBe(false);

    input.write("/exit\n");
    await running;
  });

  it("filters /sessions by current workspace by default and supports /sessions --all", async () => {
    const workspace = await makeWorkspace();
    const otherWorkspace = "/tmp/other-repo-\u001b[32mname";
    const sessionDir = await makeSessionDir();
    const store = new SessionStore({ directory: sessionDir });
    const now = new Date().toISOString();

    await store.save({
      schemaVersion: SESSION_SCHEMA_VERSION,
      id: "other-ws-1",
      title: "Other repo session",
      createdAt: now,
      updatedAt: now,
      provider: "gemini",
      model: "older-model",
      workspaceRoot: otherWorkspace,
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "other" },
      ],
    });
    await store.save({
      schemaVersion: SESSION_SCHEMA_VERSION,
      id: "no-ws-1",
      title: "Legacy session",
      createdAt: now,
      updatedAt: now,
      provider: "gemini",
      model: "mock-model",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "legacy" },
      ],
    });

    const provider = new RecordingProvider("Here.");
    const agent = new Agent(provider, new ToolRegistry(), { workspace });
    const input = new PassThrough();
    const output = new CaptureOutput();
    const running = startTerminalChat(provider, agent, { input, output, sessionStore: store });

    input.write("/sessions badflag\n");
    await waitForOutput(output, "Usage: /sessions [--all]");

    // No sessions in current workspace yet.
    input.write("/sessions\n");
    await waitForOutput(output, "No saved sessions found for this workspace. Use /sessions --all");
    expect(output.text).not.toContain("other-ws-1");

    // --all shows other and unknown workspace sessions with escaped control chars.
    input.write("/sessions --all\n");
    await waitForOutput(output, "no-ws-1");
    expect(output.text).toContain("other-ws-1");
    expect(output.text).toContain("[other: /tmp/other-repo-␛[32mname]");
    expect(output.text).toContain("[unknown workspace]");
    expect(output.text).not.toContain("\u001b");

    // Resuming another workspace's session prints model and workspace warnings,
    // and /sessions still filters by the CLI's active workspace.
    input.write("/resume other-ws-1\n");
    await waitForOutput(output, "Resumed session other-ws-1");
    expect(output.text).toContain("created with model older-model; continuing with mock-model");
    expect(output.text).toContain("created for workspace /tmp/other-repo-␛[32mname");

    input.write("/sessions\n");
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (output.text.split("No saved sessions found for this workspace.").length >= 3) {
          clearTimeout(timeout);
          output.off("captured", check);
          resolve();
        }
      };
      const timeout = setTimeout(() => {
        output.off("captured", check);
        reject(new Error("Timed out waiting for second /sessions empty-workspace message"));
      }, 2000);
      output.on("captured", check);
      check();
    });

    input.write("/exit\n");
    await running;
  });

  it("refuses /new and /resume when saving the active unsaved session fails", async () => {
    const workspace = await makeWorkspace();
    const sessionDir = await makeSessionDir();
    const store = new SessionStore({ directory: sessionDir });
    const now = new Date().toISOString();
    await store.save({
      schemaVersion: SESSION_SCHEMA_VERSION,
      id: "target-session",
      title: "Target",
      createdAt: now,
      updatedAt: now,
      provider: "gemini",
      model: "mock-model",
      workspaceRoot: workspace.root,
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "target" },
      ],
    });

    const provider = new RecordingProvider("Important reply.");
    const agent = new Agent(provider, new ToolRegistry(), { workspace });
    const originalId = agent.sessionId;
    const input = new PassThrough();
    const output = new CaptureOutput();
    const running = startTerminalChat(provider, agent, { input, output, sessionStore: store });

    // Force all saves to fail so the completed turn remains unsaved (dirty).
    const saveSpy = vi
      .spyOn(store, "save")
      .mockRejectedValue(new SessionStoreError("IO_ERROR", "Permission denied."));

    input.write("unsaved work\n");
    await waitForOutput(output, "Warning: could not save session: Permission denied.");

    input.write("/new extra\n");
    await waitForOutput(output, "Usage: /new");

    input.write("/clear extra\n");
    await waitForOutput(output, "Usage: /clear");

    input.write("/new\n");
    await waitForOutput(output, "Keeping the current session active because it could not be saved.");
    expect(agent.sessionId).toBe(originalId);
    expect(agent.history.some((m) => m.content === "unsaved work")).toBe(true);

    input.write("/resume target-session\n");
    // Wait for the second refusal message after /resume.
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (output.text.split("Keeping the current session active").length >= 3) {
          clearTimeout(timeout);
          output.off("captured", check);
          resolve();
        }
      };
      const timeout = setTimeout(() => {
        output.off("captured", check);
        reject(new Error("Timed out waiting for /resume save-failure refusal"));
      }, 2000);
      output.on("captured", check);
      check();
    });
    expect(agent.sessionId).toBe(originalId);
    expect(agent.history.some((m) => m.content === "unsaved work")).toBe(true);

    // Restore saving so /exit can persist cleanly.
    saveSpy.mockRestore();
    input.write("/exit\n");
    await running;

    const saved = await store.load(originalId);
    expect(saved.messages.some((m) => m.content === "unsaved work")).toBe(true);
  });
});
