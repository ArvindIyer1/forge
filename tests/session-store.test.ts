import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationSession } from "../src/conversation/session.js";
import { createProvider } from "../src/providers/factory.js";
import type { ChatMessage, ToolDefinition } from "../src/providers/types.js";
import {
  SESSION_SCHEMA_VERSION,
  SessionStore,
  SessionStoreError,
  type StoredSession,
  validateStoredSession,
} from "../src/storage/session-store.js";

const sdkMocks = vi.hoisted(() => ({
  geminiStream: vi.fn(),
  groqStream: vi.fn(),
}));

vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = { generateContentStream: sdkMocks.geminiStream };
  },
}));

vi.mock("groq-sdk", () => ({
  default: class {
    chat = { completions: { create: sdkMocks.groqStream } };
  },
}));

async function* chunks<T>(values: T[]): AsyncGenerator<T> {
  for (const value of values) yield value;
}

const temporaryDirs: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  await Promise.all(temporaryDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "forge-session-store-test-"));
  temporaryDirs.push(dir);
  return dir;
}

function makeStoredSession(overrides: Partial<StoredSession> = {}): StoredSession {
  const now = new Date().toISOString();
  return {
    schemaVersion: SESSION_SCHEMA_VERSION,
    id: overrides.id ?? "session-1",
    title: overrides.title ?? "Test conversation",
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    provider: overrides.provider ?? "gemini",
    model: overrides.model ?? "gemini-test",
    workspaceRoot: overrides.workspaceRoot ?? "/tmp/project",
    messages: overrides.messages ?? [
      { role: "system", content: "You are FORGE." },
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi there!" },
    ],
  };
}

describe("SessionStore", () => {
  it("creates, saves, and loads a session with metadata and schema version", async () => {
    const dir = await makeTempDir();
    const store = new SessionStore({ directory: dir });
    const session = new ConversationSession({
      provider: "gemini",
      model: "gemini-2.5",
      workspaceRoot: "/tmp/workspace",
    });
    session.append({ role: "system", content: "System instructions." });
    session.append({ role: "user", content: "Inspect the   repository layout\nplease" });
    session.append({ role: "assistant", content: "Sure, I will inspect it." });

    const snapshot = session.toStored();
    await store.save(snapshot);

    const filePath = join(dir, `${session.id}.json`);
    const info = await stat(filePath);
    if (process.platform !== "win32") {
      expect(info.mode & 0o777).toBe(0o600);
    }

    const loaded = await store.load(session.id);
    expect(loaded).toEqual(snapshot);
    expect(loaded.schemaVersion).toBe(SESSION_SCHEMA_VERSION);
    expect(loaded.title).toBe("Inspect the repository layout please");
    expect(loaded.createdAt).toBe(session.createdAt);
    expect(loaded.updatedAt).toBe(session.updatedAt);

    // Loaded snapshots are isolated clones.
    loaded.messages[1].content = "mutated";
    const reloaded = await store.load(session.id);
    expect(reloaded.messages[1].content).toBe("Inspect the   repository layout\nplease");
  });

  it("keeps multiple independent sessions isolated and lists newest first", async () => {
    const dir = await makeTempDir();
    const store = new SessionStore({ directory: dir });

    const first = makeStoredSession({
      id: "alpha-1111",
      title: "First session",
      createdAt: "2026-01-01T10:00:00.000Z",
      updatedAt: "2026-01-01T10:05:00.000Z",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "First question" },
        { role: "assistant", content: "First answer" },
      ],
    });
    const second = makeStoredSession({
      id: "beta-2222",
      title: "Second session",
      createdAt: "2026-01-02T10:00:00.000Z",
      updatedAt: "2026-01-02T10:10:00.000Z",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "Second question" },
      ],
    });

    await store.save(first);
    await store.save(second);

    const { sessions, skipped } = await store.list();
    expect(skipped).toEqual([]);
    expect(sessions.map((item) => item.id)).toEqual(["beta-2222", "alpha-1111"]);
    expect(sessions[0].messageCount).toBe(1);
    expect(sessions[1].messageCount).toBe(2);

    expect((await store.load("alpha-1111")).messages[1].content).toBe("First question");
    expect((await store.load("beta-2222")).messages[1].content).toBe("Second question");
  });

  it("preserves Gemini and Groq tool-call metadata across persistence and replays cleanly", async () => {
    const dir = await makeTempDir();
    const store = new SessionStore({ directory: dir });
    const tools: ToolDefinition[] = [
      { name: "read_file", description: "Read a file.", parameters: { type: "object" } },
    ];

    const geminiMessages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "Read README.md" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "gem-call-1",
            providerCallId: "gem-provider-1",
            providerMetadata: { thoughtSignature: "sig-abc123" },
            name: "read_file",
            arguments: { path: "README.md" },
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "gem-call-1",
        providerCallId: "gem-provider-1",
        name: "read_file",
        content: JSON.stringify({ ok: true, result: { content: "hello" } }),
      },
    ];
    await store.save(makeStoredSession({ id: "gemini-tools", provider: "gemini", messages: geminiMessages }));
    const loadedGemini = await store.load("gemini-tools");

    sdkMocks.geminiStream.mockResolvedValue(chunks([{ candidates: [{ content: { parts: [{ text: "Done." }] } }] }]));
    const gemini = createProvider({
      provider: "gemini",
      apiKey: "gem-key",
      model: "gemini-test",
      workspaceRoot: "/tmp/project",
    });
    for await (const _event of gemini.streamTurn([...loadedGemini.messages, { role: "user", content: "Summarize" }], tools)) {
      // consume
    }
    expect(sdkMocks.geminiStream.mock.calls[0][0].contents[1]).toEqual({
      role: "model",
      parts: [
        {
          functionCall: { id: "gem-provider-1", name: "read_file", args: { path: "README.md" } },
          thoughtSignature: "sig-abc123",
        },
      ],
    });

    const groqMessages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "Read README.md" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "groq-bad-1",
            providerCallId: "groq-bad-1",
            name: "read_file",
            arguments: null,
            argumentError: "Tool arguments were not valid JSON.",
            rawArguments: "{bad",
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "groq-bad-1",
        providerCallId: "groq-bad-1",
        name: "read_file",
        content: JSON.stringify({ ok: false, error: "Tool arguments were not valid JSON." }),
      },
    ];
    await store.save(makeStoredSession({ id: "groq-tools", provider: "groq", messages: groqMessages }));
    const loadedGroq = await store.load("groq-tools");

    sdkMocks.groqStream.mockResolvedValue(chunks([{ choices: [{ delta: { content: "Recovered." } }] }]));
    const groq = createProvider({
      provider: "groq",
      apiKey: "groq-key",
      model: "groq-test",
      workspaceRoot: "/tmp/project",
    });
    for await (const _event of groq.streamTurn(loadedGroq.messages, tools)) {
      // consume
    }
    expect(sdkMocks.groqStream.mock.calls[0][0].messages).toEqual(
      expect.arrayContaining([
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "groq-bad-1", type: "function", function: { name: "read_file", arguments: "{}" } }],
        },
        {
          role: "tool",
          tool_call_id: "groq-bad-1",
          content: JSON.stringify({ ok: false, error: "Tool arguments were not valid JSON." }),
        },
      ]),
    );
  });

  it("handles corrupted session files and broken tool-call associations safely", async () => {
    const dir = await makeTempDir();
    const store = new SessionStore({ directory: dir });

    await writeFile(join(dir, "bad-json.json"), "{ not valid json");
    await writeFile(join(dir, "not-object.json"), "[]");
    await writeFile(
      join(dir, "wrong-id.json"),
      JSON.stringify(makeStoredSession({ id: "different-id" })),
    );
    await writeFile(
      join(dir, "orphan-tool.json"),
      JSON.stringify(
        makeStoredSession({
          id: "orphan-tool",
          messages: [
            { role: "system", content: "sys" },
            { role: "tool", toolCallId: "missing", name: "read_file", content: "{}" },
          ],
        }),
      ),
    );
    await writeFile(
      join(dir, "unresolved-call.json"),
      JSON.stringify(
        makeStoredSession({
          id: "unresolved-call",
          messages: [
            { role: "system", content: "sys" },
            {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: "a" } }],
            },
          ],
        }),
      ),
    );
    await writeFile(
      join(dir, "mismatched-name.json"),
      JSON.stringify(
        makeStoredSession({
          id: "mismatched-name",
          messages: [
            { role: "system", content: "sys" },
            {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "call-1", name: "read_file", arguments: {} }],
            },
            { role: "tool", toolCallId: "call-1", name: "list_files", content: "{}" },
          ],
        }),
      ),
    );
    await writeFile(
      join(dir, "duplicate-call.json"),
      JSON.stringify(
        makeStoredSession({
          id: "duplicate-call",
          messages: [
            { role: "system", content: "sys" },
            {
              role: "assistant",
              content: "",
              toolCalls: [
                { id: "dup", name: "read_file", arguments: {} },
                { id: "dup", name: "list_files", arguments: {} },
              ],
            },
            { role: "tool", toolCallId: "dup", name: "read_file", content: "{}" },
            { role: "tool", toolCallId: "dup", name: "list_files", content: "{}" },
          ],
        }),
      ),
    );

    for (const id of [
      "bad-json",
      "not-object",
      "wrong-id",
      "orphan-tool",
      "unresolved-call",
      "mismatched-name",
      "duplicate-call",
    ]) {
      await expect(store.load(id)).rejects.toMatchObject({ name: "SessionStoreError", code: "CORRUPTED" });
    }

    const listed = await store.list();
    expect(listed.sessions).toEqual([]);
    expect(listed.skipped).toHaveLength(7);
  });

  it("handles missing sessions, invalid IDs, and ambiguous prefixes", async () => {
    const dir = await makeTempDir();
    const store = new SessionStore({ directory: dir });

    await expect(store.load("does-not-exist")).rejects.toMatchObject({
      name: "SessionStoreError",
      code: "NOT_FOUND",
    });
    await expect(store.load("../escape")).rejects.toMatchObject({
      name: "SessionStoreError",
      code: "INVALID_ID",
    });
    await expect(store.resolveId("../escape")).rejects.toMatchObject({ code: "INVALID_ID" });
    await expect(store.resolveId("   ")).rejects.toMatchObject({ code: "INVALID_ID" });

    await store.save(makeStoredSession({ id: "abcd-1111" }));
    await store.save(makeStoredSession({ id: "abcd-2222" }));
    await store.save(makeStoredSession({ id: "efgh-3333" }));

    expect(await store.resolveId("efgh")).toBe("efgh-3333");
    await expect(store.resolveId("abcd")).rejects.toMatchObject({ code: "INVALID_ID" });
    await expect(store.resolveId("zzzz")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects incompatible or missing schema versions", async () => {
    const dir = await makeTempDir();
    const store = new SessionStore({ directory: dir });

    const missingVersion = { ...makeStoredSession({ id: "no-ver" }) } as Record<string, unknown>;
    delete missingVersion.schemaVersion;
    expect(() => validateStoredSession(missingVersion)).toThrow(SessionStoreError);
    try {
      validateStoredSession(missingVersion);
    } catch (error) {
      expect((error as SessionStoreError).code).toBe("INCOMPATIBLE_SCHEMA");
    }

    await writeFile(
      join(dir, "future-ver.json"),
      JSON.stringify({ ...makeStoredSession({ id: "future-ver" }), schemaVersion: 99 }),
    );
    await expect(store.load("future-ver")).rejects.toMatchObject({
      name: "SessionStoreError",
      code: "INCOMPATIBLE_SCHEMA",
    });
  });

  it("performs atomic writes, ignores leftover temp files, and preserves prior data on failure", async () => {
    const dir = await makeTempDir();
    const store = new SessionStore({ directory: dir });

    // Simulate concurrent saves for the same session.
    const updates = Array.from({ length: 10 }, (_, index) =>
      makeStoredSession({
        id: "concurrent-1",
        title: `Update ${index}`,
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: `Message ${index}` },
        ],
      }),
    );
    await Promise.all(updates.map((snapshot) => store.save(snapshot)));

    const loaded = await store.load("concurrent-1");
    expect(loaded.title).toBe("Update 9");

    // No temp files should remain after successful writes.
    const filesAfterSave = await readdir(dir);
    expect(filesAfterSave.filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // Interrupted temp file should be ignored by list().
    await writeFile(join(dir, ".concurrent-1.aborted.tmp"), "{ partial write");
    const listed = await store.list();
    expect(listed.sessions.map((item) => item.id)).toEqual(["concurrent-1"]);
    expect(listed.skipped).toEqual([]);

    // Saving an invalid session must not corrupt or overwrite the existing valid file.
    const invalid = {
      ...makeStoredSession({ id: "concurrent-1" }),
      messages: [{ role: "tool", toolCallId: "broken", name: "x", content: "{}" }],
    } as unknown as StoredSession;
    await expect(store.save(invalid)).rejects.toMatchObject({ code: "CORRUPTED" });
    expect((await store.load("concurrent-1")).title).toBe("Update 9");
  });

  it("redacts configured secrets and refuses to persist extra metadata fields", async () => {
    const dir = await makeTempDir();
    const secret = "sk-super-secret-token-12345";
    const store = new SessionStore({ directory: dir, secrets: [secret] });

    const withExtra = {
      ...makeStoredSession({
        id: "safe-session",
        title: `Key is ${secret}`,
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: `Oops pasted ${secret}` },
          { role: "assistant", content: `Echo ${secret}`, },
        ],
      }),
      apiKey: secret,
      env: { GEMINI_API_KEY: secret },
    } as unknown as StoredSession;

    await store.save(withExtra);
    const raw = await readFile(join(dir, "safe-session.json"), "utf8");
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain("GEMINI_API_KEY");
    expect(raw).not.toContain('"apiKey"');
    expect(raw).toContain("[redacted]");
  });

  it("refuses symlinked session files and directories", async () => {
    const dir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const outsideFile = join(outsideDir, "outside.json");
    await writeFile(outsideFile, JSON.stringify(makeStoredSession({ id: "linked" })));

    await symlink(outsideFile, join(dir, "linked.json"));
    const store = new SessionStore({ directory: dir });
    await expect(store.load("linked")).rejects.toMatchObject({ code: "IO_ERROR" });
    await expect(store.save(makeStoredSession({ id: "linked" }))).rejects.toMatchObject({ code: "IO_ERROR" });

    const linkDir = join(outsideDir, "dir-link");
    await symlink(dir, linkDir);
    const linkedStore = new SessionStore({ directory: linkDir });
    await expect(linkedStore.list()).rejects.toMatchObject({ code: "IO_ERROR" });
  });
});
