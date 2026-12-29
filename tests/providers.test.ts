import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/config/env.js";
import { createProvider } from "../src/providers/factory.js";
import type { ChatMessage, ToolDefinition } from "../src/providers/types.js";
import { createDefaultToolRegistry } from "../src/tools/create-default.js";
import { SESSION_SCHEMA_VERSION, validateStoredSession } from "../src/storage/session-store.js";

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

const config = (provider: "gemini" | "groq"): AppConfig => ({
  provider,
  apiKey: `${provider}-secret-key`,
  model: `${provider}-test-model`,
  workspaceRoot: "/tmp/forge-test",
});

const fileTools: ToolDefinition[] = [
  {
    name: "read_file",
    description: "Read a workspace file.",
    parameters: { type: "object", properties: { path: { type: "string" } } },
  },
];

async function* chunks<T>(values: T[]): AsyncGenerator<T> {
  for (const value of values) yield value;
}

describe("provider adapters", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("selects the configured provider through the factory", () => {
    const gemini = createProvider(config("gemini"));
    const groq = createProvider(config("groq"));

    expect([gemini.id, gemini.model]).toEqual(["gemini", "gemini-test-model"]);
    expect([groq.id, groq.model]).toEqual(["groq", "groq-test-model"]);
  });

  it("maps Gemini function calls and streams mocked text", async () => {
    sdkMocks.geminiStream.mockResolvedValue(
      chunks([
        { text: "Looking. " },
        {
          text: "",
          candidates: [{ content: { parts: [{ functionCall: { id: "g-call-1", name: "read_file", args: { path: "README.md" } }, thoughtSignature: "opaque-signature" }] } }],
        },
      ]),
    );
    const provider = createProvider(config("gemini"));
    const messages: ChatMessage[] = [
      { role: "system", content: "Read-only assistant." },
      { role: "user", content: "Read README" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "prior-call", providerCallId: "prior-provider-call", providerMetadata: { thoughtSignature: "prior-signature" }, name: "read_file", arguments: { path: "README.md" } }],
      },
      {
        role: "tool",
        toolCallId: "prior-call",
        providerCallId: "prior-provider-call",
        name: "read_file",
        content: "{\"ok\":true,\"result\":{\"content\":\"hello\"}}",
      },
      { role: "user", content: "Summarize it" },
    ];
    const events = [];
    for await (const event of provider.streamTurn(messages, fileTools)) events.push(event);

    expect(events).toEqual([
      { type: "text_delta", text: "Looking. " },
      {
        type: "turn_complete",
        toolCalls: [{ id: "g-call-1", providerCallId: "g-call-1", providerMetadata: { thoughtSignature: "opaque-signature" }, name: "read_file", arguments: { path: "README.md" } }],
      },
    ]);
    expect(sdkMocks.geminiStream).toHaveBeenCalledWith({
      model: "gemini-test-model",
      contents: [
        { role: "user", parts: [{ text: "Read README" }] },
        {
          role: "model",
          parts: [
            {
              functionCall: {
                id: "prior-provider-call",
                name: "read_file",
                args: { path: "README.md" },
              },
              thoughtSignature: "prior-signature",
            },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "prior-provider-call",
                name: "read_file",
                response: { result: { ok: true, result: { content: "hello" } } },
              },
            },
          ],
        },
        { role: "user", parts: [{ text: "Summarize it" }] },
      ],
      config: {
        systemInstruction: "Read-only assistant.",
        tools: [
          {
            functionDeclarations: [
              {
                name: "read_file",
                description: "Read a workspace file.",
                parametersJsonSchema: fileTools[0].parameters,
              },
            ],
          },
        ],
      },
    });
  });

  it("assembles Groq streamed argument fragments and maps the tool request", async () => {
    sdkMocks.groqStream.mockResolvedValue(
      chunks([
        {
          choices: [
            {
              delta: {
                content: "Checking. ",
                tool_calls: [
                  {
                    index: 0,
                    id: "groq-call-1",
                    function: { name: "read_file", arguments: '{"path":' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }],
              },
            },
          ],
        },
      ]),
    );
    const provider = createProvider(config("groq"));
    const messages: ChatMessage[] = [
      { role: "system", content: "Read-only assistant." },
      { role: "user", content: "Read README" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "old-call", providerCallId: "old-call", name: "read_file", arguments: { path: "README.md" } }],
      },
      {
        role: "tool",
        toolCallId: "old-call",
        providerCallId: "old-call",
        name: "read_file",
        content: "{\"ok\":true}",
      },
    ];
    const events = [];
    for await (const event of provider.streamTurn(messages, fileTools)) events.push(event);

    expect(events).toEqual([
      { type: "text_delta", text: "Checking. " },
      {
        type: "turn_complete",
        toolCalls: [
          { id: "groq-call-1", providerCallId: "groq-call-1", name: "read_file", arguments: { path: "README.md" } },
        ],
      },
    ]);
    expect(sdkMocks.groqStream).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "groq-test-model",
        stream: true,
        tools: [
          {
            type: "function",
            function: {
              name: "read_file",
              description: "Read a workspace file.",
              parameters: fileTools[0].parameters,
            },
          },
        ],
        messages: expect.arrayContaining([
          { role: "assistant", content: null, tool_calls: [expect.objectContaining({ id: "old-call" })] },
          { role: "tool", tool_call_id: "old-call", content: "{\"ok\":true}" },
        ]),
      }),
      undefined,
    );
  });

  it("turns malformed Groq JSON into a recoverable call and replays valid history JSON", async () => {
    sdkMocks.groqStream.mockResolvedValueOnce(chunks([{
      choices: [{ delta: { tool_calls: [{ index: 0, id: "bad-call", function: { name: "read_file", arguments: "{bad" } }] } }],
    }])).mockResolvedValueOnce(chunks([{ choices: [{ delta: { content: "Recovered." } }] }]));
    const provider = createProvider(config("groq"));
    const firstTurn = [];
    for await (const event of provider.streamTurn([{ role: "user", content: "Read README" }], fileTools)) firstTurn.push(event);

    expect(firstTurn).toMatchObject([{ type: "turn_complete", toolCalls: [{ argumentError: "Tool arguments were not valid JSON.", rawArguments: "{bad" }] }]);
    const badCall = (firstTurn[0] as Extract<(typeof firstTurn)[number], { type: "turn_complete" }>).toolCalls[0];
    const history: ChatMessage[] = [
      { role: "user", content: "Read README" },
      { role: "assistant", content: "", toolCalls: [badCall] },
      { role: "tool", toolCallId: badCall.id, providerCallId: badCall.providerCallId, name: badCall.name, content: JSON.stringify({ ok: false, error: badCall.argumentError }) },
    ];
    for await (const _event of provider.streamTurn(history, fileTools)) { /* consume recovery response */ }

    const replay = sdkMocks.groqStream.mock.calls[1][0].messages;
    expect(replay).toEqual(expect.arrayContaining([
      { role: "assistant", content: null, tool_calls: [{ id: "bad-call", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "bad-call", content: expect.stringContaining("not valid JSON") },
    ]));
  });

  it("reads Gemini text directly from parts without touching chunk.text when candidates exist", async () => {
    const textGetter = vi.fn(() => {
      throw new Error("chunk.text getter should not be accessed when parts are present");
    });
    const chunk = {
      candidates: [
        {
          content: {
            parts: [
              { text: "internal reasoning", thought: true },
              { text: "Checking files. " },
              {
                functionCall: { id: "g-call-1", name: "list_files", args: { path: "." } },
                thoughtSignature: "sig-1",
              },
            ],
          },
        },
      ],
    };
    Object.defineProperty(chunk, "text", { get: textGetter });
    sdkMocks.geminiStream.mockResolvedValue(chunks([chunk]));

    const provider = createProvider(config("gemini"));
    const events = [];
    for await (const event of provider.streamTurn([{ role: "user", content: "List files" }], fileTools)) {
      events.push(event);
    }

    expect(textGetter).not.toHaveBeenCalled();
    expect(events).toEqual([
      { type: "text_delta", text: "Checking files. " },
      {
        type: "turn_complete",
        toolCalls: [
          {
            id: "g-call-1",
            providerCallId: "g-call-1",
            providerMetadata: { thoughtSignature: "sig-1" },
            name: "list_files",
            arguments: { path: "." },
          },
        ],
      },
    ]);
  });

  it("groups multiple Gemini function responses in one user turn and preserves per-part thought signatures", async () => {
    sdkMocks.geminiStream.mockResolvedValue(chunks([{ candidates: [{ content: { parts: [{ text: "Done." }] } }] }]));
    const provider = createProvider(config("gemini"));
    const messages: ChatMessage[] = [
      { role: "user", content: "Inspect workspace" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "g-call-1",
            providerCallId: "g-call-1",
            providerMetadata: { thoughtSignature: "sig-first" },
            name: "list_files",
            arguments: { path: "." },
          },
          {
            id: "g-call-2",
            providerCallId: "g-call-2",
            name: "read_file",
            arguments: { path: "README.md" },
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "g-call-1",
        providerCallId: "g-call-1",
        name: "list_files",
        content: JSON.stringify({ ok: true, result: ["README.md"] }),
      },
      {
        role: "tool",
        toolCallId: "g-call-2",
        providerCallId: "g-call-2",
        name: "read_file",
        content: JSON.stringify({ ok: true, result: { content: "hello" } }),
      },
    ];

    for await (const _event of provider.streamTurn(messages, fileTools)) {
      // Consume response stream.
    }

    expect(sdkMocks.geminiStream).toHaveBeenCalledWith(
      expect.objectContaining({
        contents: [
          { role: "user", parts: [{ text: "Inspect workspace" }] },
          {
            role: "model",
            parts: [
              {
                functionCall: { id: "g-call-1", name: "list_files", args: { path: "." } },
                thoughtSignature: "sig-first",
              },
              {
                functionCall: { id: "g-call-2", name: "read_file", args: { path: "README.md" } },
              },
            ],
          },
          {
            role: "user",
            parts: [
              {
                functionResponse: {
                  id: "g-call-1",
                  name: "list_files",
                  response: { result: { ok: true, result: ["README.md"] } },
                },
              },
              {
                functionResponse: {
                  id: "g-call-2",
                  name: "read_file",
                  response: { result: { ok: true, result: { content: "hello" } } },
                },
              },
            ],
          },
        ],
      }),
    );
  });

  it("classifies Gemini 400 validation errors accurately instead of blaming the model", () => {
    const gemini = createProvider(config("gemini"));

    const missingSignature = gemini.formatError({
      status: 400,
      message:
        "Function call is missing a thought_signature in functionCall parts; missing thought_signature may lead to degraded model performance. key=gemini-secret-key",
    });
    expect(missingSignature).toContain("HTTP 400");
    expect(missingSignature).toContain("thought_signature");
    expect(missingSignature).not.toContain("Check GEMINI_MODEL");
    expect(missingSignature).not.toContain("gemini-secret-key");

    const invalidModel404 = gemini.formatError({
      status: 404,
      message: "models/gemini-test-model is not found for API version v1beta",
    });
    expect(invalidModel404).toContain('could not use model "gemini-test-model"');

    const invalidModel400 = gemini.formatError({
      status: 400,
      message: "Invalid model name: gemini-test-model",
    });
    expect(invalidModel400).toContain('could not use model "gemini-test-model"');

    const generic400 = gemini.formatError({
      status: 400,
      message: "Request contains an invalid argument.",
    });
    expect(generic400).toBe("Gemini request failed (HTTP 400): Request contains an invalid argument.");
  });

  it("formats authentication, quota, network, and secret-safe provider errors", () => {
    const groq = createProvider(config("groq"));
    const gemini = createProvider(config("gemini"));

    expect(groq.formatError({ status: 401, message: "invalid api key" })).toContain("GROQ_API_KEY");
    expect(groq.formatError({ status: 429, message: "rate limit reached" })).toContain("quota or rate limit");
    expect(groq.formatError({ code: "ENOTFOUND", message: "network unavailable" })).toContain("internet connection");
    expect(gemini.formatError({ status: 401, message: "gemini-secret-key invalid" })).not.toContain("gemini-secret-key");
  });

  it("sends write and edit declarations through both provider adapters", async () => {
    const definitions = createDefaultToolRegistry().definitions();
    sdkMocks.geminiStream.mockResolvedValue(chunks([{ candidates: [{ content: { parts: [] } }] }]));
    const gemini = createProvider(config("gemini"));
    for await (const _event of gemini.streamTurn([{ role: "user", content: "Change a file" }], definitions)) {
      // Consume the mocked response so the request is made.
    }
    const geminiRequest = sdkMocks.geminiStream.mock.calls[0][0];
    const geminiNames = geminiRequest.config.tools[0].functionDeclarations.map((tool: { name: string }) => tool.name);
    expect(geminiNames).toContain("write_file");
    expect(geminiNames).toContain("edit_file");
    expect(geminiNames).toContain("delete_file");

    sdkMocks.groqStream.mockResolvedValue(chunks([{ choices: [{ delta: {} }] }]));
    const groq = createProvider(config("groq"));
    for await (const _event of groq.streamTurn([{ role: "user", content: "Change a file" }], definitions)) {
      // Consume the mocked response so the request is made.
    }
    const groqRequest = sdkMocks.groqStream.mock.calls[0][0];
    const groqNames = groqRequest.tools.map((tool: { function: { name: string } }) => tool.function.name);
    expect(groqNames).toContain("write_file");
    expect(groqNames).toContain("edit_file");
    expect(groqNames).toContain("delete_file");
  });

  it("generates unique fallback tool call IDs across Gemini turns without collisions", async () => {
    const provider = createProvider(config("gemini"));
    const callIds: string[] = [];

    for (let turn = 0; turn < 2; turn += 1) {
      sdkMocks.geminiStream.mockResolvedValueOnce(
        chunks([
          {
            candidates: [
              {
                content: {
                  parts: [{ functionCall: { name: "read_file", args: { path: "README.md" } } }],
                },
              },
            ],
          },
        ]),
      );

      for await (const event of provider.streamTurn([{ role: "user", content: "Read README" }], fileTools)) {
        if (event.type === "turn_complete") {
          expect(event.toolCalls).toHaveLength(1);
          expect(event.toolCalls[0].providerCallId).toBeUndefined();
          callIds.push(event.toolCalls[0].id);
        }
      }
    }

    expect(callIds).toHaveLength(2);
    expect(callIds[0]).not.toBe(callIds[1]);
    expect(callIds[0]).toMatch(/^forge-gemini-call-[0-9a-f-]{36}$/);
    expect(callIds[1]).toMatch(/^forge-gemini-call-[0-9a-f-]{36}$/);

    const now = new Date().toISOString();
    expect(() =>
      validateStoredSession({
        schemaVersion: SESSION_SCHEMA_VERSION,
        id: "gemini-fallback-ids",
        title: "Fallback IDs",
        createdAt: now,
        updatedAt: now,
        provider: "gemini",
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "Read twice" },
          { role: "assistant", content: "", toolCalls: [{ id: callIds[0], name: "read_file", arguments: { path: "README.md" } }] },
          { role: "tool", toolCallId: callIds[0], name: "read_file", content: "{\"ok\":true}" },
          { role: "assistant", content: "", toolCalls: [{ id: callIds[1], name: "read_file", arguments: { path: "README.md" } }] },
          { role: "tool", toolCallId: callIds[1], name: "read_file", content: "{\"ok\":true}" },
        ],
      }),
    ).not.toThrow();
  });

  it("generates unique fallback tool call IDs across Groq provider instances", async () => {
    const callIds: string[] = [];

    for (let restart = 0; restart < 2; restart += 1) {
      const provider = createProvider(config("groq"));
      sdkMocks.groqStream.mockResolvedValueOnce(
        chunks([
          {
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, function: { name: "read_file", arguments: '{"path":"README.md"}' } }],
                },
              },
            ],
          },
        ]),
      );

      for await (const event of provider.streamTurn([{ role: "user", content: "Read README" }], fileTools)) {
        if (event.type === "turn_complete") {
          expect(event.toolCalls).toHaveLength(1);
          callIds.push(event.toolCalls[0].id);
        }
      }
    }

    expect(callIds).toHaveLength(2);
    expect(callIds[0]).not.toBe(callIds[1]);
    expect(callIds[0]).toMatch(/^groq-call-[0-9a-f-]{36}$/);
    expect(callIds[1]).toMatch(/^groq-call-[0-9a-f-]{36}$/);

    const now = new Date().toISOString();
    expect(() =>
      validateStoredSession({
        schemaVersion: SESSION_SCHEMA_VERSION,
        id: "groq-fallback-ids",
        title: "Fallback IDs",
        createdAt: now,
        updatedAt: now,
        provider: "groq",
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "Read twice" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: callIds[0], providerCallId: callIds[0], name: "read_file", arguments: { path: "README.md" } }],
          },
          { role: "tool", toolCallId: callIds[0], providerCallId: callIds[0], name: "read_file", content: "{\"ok\":true}" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: callIds[1], providerCallId: callIds[1], name: "read_file", arguments: { path: "README.md" } }],
          },
          { role: "tool", toolCallId: callIds[1], providerCallId: callIds[1], name: "read_file", content: "{\"ok\":true}" },
        ],
      }),
    ).not.toThrow();
  });
});
