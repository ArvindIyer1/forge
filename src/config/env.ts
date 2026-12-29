import { z } from "zod";
import { resolve } from "node:path";
import type { ProviderId } from "../providers/types.js";

export interface AppConfig {
  provider: ProviderId;
  apiKey: string;
  model: string;
  workspaceRoot: string;
  sessionsDir?: string;
}

export const providerSchema = z.enum(["gemini", "groq"]);
const requiredValue = z.string().trim().min(1);

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  const providerValue = environment.MODEL_PROVIDER ?? "gemini";
  const providerResult = providerSchema.safeParse(providerValue.trim());

  if (!providerResult.success) {
    throw new Error('Invalid MODEL_PROVIDER. Choose "gemini" or "groq".');
  }

  const provider = providerResult.data;
  const keyName = provider === "gemini" ? "GEMINI_API_KEY" : "GROQ_API_KEY";
  const modelName = provider === "gemini" ? "GEMINI_MODEL" : "GROQ_MODEL";
  const values = z
    .object({ apiKey: requiredValue, model: requiredValue })
    .safeParse({ apiKey: environment[keyName], model: environment[modelName] });

  if (!values.success) {
    const missingNames = values.error.issues.map((issue) =>
      issue.path[0] === "apiKey" ? keyName : modelName,
    );
    const uniqueNames = [...new Set(missingNames)];
    throw new Error(
      `Missing required environment variable${uniqueNames.length === 1 ? "" : "s"}: ${uniqueNames.join(", ")}. ` +
        "Add the selected provider's settings to your .env file. See .env.example.",
    );
  }

  const workspace = z.string().trim().min(1).safeParse(environment.FORGE_WORKSPACE ?? process.cwd());
  if (!workspace.success) {
    throw new Error("FORGE_WORKSPACE must be a non-empty directory path.");
  }

  let sessionsDir: string | undefined;
  if (environment.FORGE_SESSIONS_DIR !== undefined) {
    const parsedSessionsDir = requiredValue.safeParse(environment.FORGE_SESSIONS_DIR);
    if (!parsedSessionsDir.success) {
      throw new Error("FORGE_SESSIONS_DIR must be a non-empty directory path.");
    }
    sessionsDir = resolve(parsedSessionsDir.data);
  }

  return {
    provider,
    ...values.data,
    workspaceRoot: resolve(workspace.data),
    ...(sessionsDir !== undefined ? { sessionsDir } : {}),
  };
}

/** Collect all configured provider secrets (active and inactive) for session redaction. */
export function collectConfiguredSecrets(
  config: AppConfig,
  environment: NodeJS.ProcessEnv = process.env,
): string[] {
  const candidates = [config.apiKey, environment.GEMINI_API_KEY, environment.GROQ_API_KEY];
  const secrets = new Set<string>();
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    const trimmed = candidate.trim();
    if (trimmed.length > 0) secrets.add(trimmed);
    if (candidate !== trimmed) secrets.add(candidate);
  }
  return [...secrets];
}
