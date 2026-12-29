import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { collectConfiguredSecrets, loadConfig } from "../src/config/env.js";

describe("loadConfig", () => {
  it("defaults to Gemini and reads its settings", () => {
    expect(
      loadConfig({
        GEMINI_API_KEY: "gemini-test-key",
        GEMINI_MODEL: "gemini-model",
        FORGE_WORKSPACE: "/tmp/forge-workspace",
      }),
    ).toEqual({
      provider: "gemini",
      apiKey: "gemini-test-key",
      model: "gemini-model",
      workspaceRoot: "/tmp/forge-workspace",
    });
  });

  it("loads only the selected provider's settings", () => {
    expect(
      loadConfig({
        MODEL_PROVIDER: "groq",
        GROQ_API_KEY: "groq-test-key",
        GROQ_MODEL: "groq-model",
        FORGE_WORKSPACE: ".",
      }),
    ).toMatchObject({ provider: "groq", apiKey: "groq-test-key", model: "groq-model" });
  });

  it("rejects an unsupported provider", () => {
    expect(() =>
      loadConfig({ MODEL_PROVIDER: "other", GEMINI_API_KEY: "key", GEMINI_MODEL: "model" }),
    ).toThrow('Invalid MODEL_PROVIDER. Choose "gemini" or "groq".');
  });

  it("reports a missing selected API key and model", () => {
    expect(() => loadConfig({ MODEL_PROVIDER: "groq" })).toThrow("GROQ_API_KEY, GROQ_MODEL");
  });

  it("loads and resolves FORGE_SESSIONS_DIR when provided and rejects blank values", () => {
    const config = loadConfig({
      GEMINI_API_KEY: "gemini-test-key",
      GEMINI_MODEL: "gemini-model",
      FORGE_WORKSPACE: "/tmp/forge-workspace",
      FORGE_SESSIONS_DIR: "  ./custom-sessions  ",
    });
    expect(config.sessionsDir).toBe(resolve("./custom-sessions"));

    expect(() =>
      loadConfig({
        GEMINI_API_KEY: "gemini-test-key",
        GEMINI_MODEL: "gemini-model",
        FORGE_SESSIONS_DIR: "   ",
      }),
    ).toThrow("FORGE_SESSIONS_DIR must be a non-empty directory path.");
  });

  it("collects active and inactive configured secrets without duplicates or blanks", () => {
    const config = loadConfig({
      MODEL_PROVIDER: "gemini",
      GEMINI_API_KEY: "gem-secret",
      GEMINI_MODEL: "gemini-model",
    });
    expect(
      collectConfiguredSecrets(config, {
        GEMINI_API_KEY: "gem-secret",
        GROQ_API_KEY: "  groq-secret  ",
      }),
    ).toEqual(["gem-secret", "groq-secret", "  groq-secret  "]);
  });
});
