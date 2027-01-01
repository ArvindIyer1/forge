import { resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { Agent } from "../agent/agent.js";
import type { ModelProvider } from "../providers/types.js";
import { SessionStoreError, type SessionStore } from "../storage/session-store.js";
import type { ProposedFileChange } from "../tools/file-changes.js";
import type { ApprovalDecision } from "../tools/types.js";
import { renderGitToolResult } from "./git-renderers.js";
import { escapeTerminalControls } from "./terminal-format.js";

interface TerminalOptions {
  input?: Readable;
  output?: Writable;
  sessionStore?: SessionStore;
  workspaceRoot?: string;
}

interface LineWaiter {
  resolve: (line: string | null) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().slice(0, 16).replace("T", " ");
}

function formatSessionError(error: unknown): string {
  if (error instanceof SessionStoreError) {
    return escapeTerminalControls(error.message);
  }
  return escapeTerminalControls(error instanceof Error ? error.message : String(error));
}

export async function startTerminalChat(
  provider: ModelProvider,
  agent: Agent,
  options: TerminalOptions = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const sessionStore = options.sessionStore;
  const currentWorkspaceRoot = options.workspaceRoot ?? agent.sessionMetadata.workspaceRoot;
  const normalizedCurrentWorkspace = currentWorkspaceRoot ? resolve(currentWorkspaceRoot) : undefined;
  const isTerminal = Boolean((input as Readable & { isTTY?: boolean }).isTTY);
  const terminal = createInterface({ input, output, terminal: isTerminal });
  const queuedLines: string[] = [];
  const waiters: LineWaiter[] = [];
  let closed = false;
  let activeController: AbortController | undefined;
  let interrupted = false;
  let dirty = false;
  let currentSessionPersisted = false;

  const removeWaiter = (waiter: LineWaiter): void => {
    const index = waiters.indexOf(waiter);
    if (index >= 0) waiters.splice(index, 1);
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
  };

  const nextLine = (signal?: AbortSignal): Promise<string | null> => {
    signal?.throwIfAborted();
    if (queuedLines.length) return Promise.resolve(queuedLines.shift()!);
    if (closed) return Promise.resolve(null);

    return new Promise((resolve, reject) => {
      const waiter: LineWaiter = { resolve, reject, signal };
      if (signal) {
        waiter.onAbort = () => {
          removeWaiter(waiter);
          reject(signal.reason ?? new Error("Approval cancelled."));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      waiters.push(waiter);
    });
  };

  terminal.on("line", (line) => {
    const waiter = waiters.shift();
    if (waiter) {
      removeWaiter(waiter);
      waiter.resolve(line);
    } else {
      queuedLines.push(line);
    }
  });
  terminal.on("close", () => {
    closed = true;
    for (const waiter of waiters.splice(0)) {
      removeWaiter(waiter);
      waiter.resolve(null);
    }
  });
  terminal.on("SIGINT", () => {
    interrupted = true;
    activeController?.abort(new Error("Cancelled by user."));
    terminal.close();
  });

  const persistCurrentSession = async (force = false): Promise<boolean> => {
    if (!sessionStore) return true;
    if (!force && !dirty) return true;
    if (!agent.hasConversationContent() && !currentSessionPersisted) return true;

    try {
      await sessionStore.save(agent.getSessionSnapshot());
      currentSessionPersisted = true;
      dirty = false;
      return true;
    } catch (error) {
      output.write(`Warning: could not save session: ${formatSessionError(error)}\n`);
      return false;
    }
  };

  const confirmAction = async (prompt: string): Promise<boolean> => {
    output.write(prompt);
    const answer = await nextLine();
    if (answer === null) return false;
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  };

  const requestApproval = async (
    proposal: ProposedFileChange,
    signal?: AbortSignal,
  ): Promise<ApprovalDecision> => {
    output.write(`\nProposed ${proposal.operation}: ${escapeTerminalControls(proposal.path)}\n`);
    output.write(`${escapeTerminalControls(proposal.diff)}\n`);
    output.write("Approve this change? [A]pprove / [R]eject (Enter rejects): ");

    while (true) {
      const rawAnswer = await nextLine(signal);
      if (rawAnswer === null) {
        const closedError = new Error("Approval prompt closed.");
        output.write("\nApproval prompt closed.\n");
        activeController?.abort(closedError);
        throw closedError;
      }
      const answer = rawAnswer.trim().toLowerCase();
      if (answer === "a" || answer === "approve") {
        output.write("Approved.\n");
        return "approved";
      }
      if (!answer || answer === "r" || answer === "reject") {
        output.write("Rejected. No file change was made.\n");
        return "rejected";
      }
      output.write("Enter A to approve or R to reject. Pressing Enter rejects.\n");
      output.write("[A]pprove / [R]eject: ");
    }
  };

  output.write(
    `FORGE agent (${provider.id}/${provider.model}). Commands: /sessions [--all], /resume <id>, /rename <title>, /delete <id>, /new, /clear, /exit.\n`,
  );

  try {
    while (!interrupted) {
      const line = await nextLine();
      if (line === null) break;

      const message = line.trim();
      if (!message) continue;
      if (message === "/exit") break;

      if (message === "/sessions" || message.startsWith("/sessions ")) {
        if (!sessionStore) {
          output.write("Session persistence is not configured.\n");
          continue;
        }
        const rawArg = message.slice("/sessions".length).trim();
        if (rawArg !== "" && rawArg !== "--all") {
          output.write("Usage: /sessions [--all]\n");
          continue;
        }
        const showAll = rawArg === "--all";
        try {
          const listOptions = !showAll && currentWorkspaceRoot
            ? { workspaceRoot: currentWorkspaceRoot }
            : undefined;
          const { sessions, skipped, truncated } = await sessionStore.list(listOptions);
          if (sessions.length === 0) {
            if (showAll || !currentWorkspaceRoot) {
              output.write("No saved sessions found.\n");
            } else {
              output.write(
                "No saved sessions found for this workspace. Use /sessions --all to view sessions from other workspaces.\n",
              );
            }
          } else {
            output.write(
              showAll || !currentWorkspaceRoot
                ? "Saved sessions:\n"
                : `Saved sessions for ${escapeTerminalControls(currentWorkspaceRoot)}:\n`,
            );
            for (const session of sessions) {
              const marker = session.id === agent.sessionId ? "*" : " ";
              const title = escapeTerminalControls(session.title);
              const timestamp = formatTimestamp(session.updatedAt);
              const providerInfo = session.provider ? ` [${session.provider}]` : "";
              let workspaceInfo = "";
              if (showAll && normalizedCurrentWorkspace) {
                if (!session.workspaceRoot) {
                  workspaceInfo = " [unknown workspace]";
                } else if (resolve(session.workspaceRoot) !== normalizedCurrentWorkspace) {
                  workspaceInfo = ` [other: ${escapeTerminalControls(session.workspaceRoot)}]`;
                }
              }
              output.write(
                `${marker} ${session.id}  ${timestamp}  (${session.messageCount} msgs)${providerInfo}${workspaceInfo}  ${title}\n`,
              );
            }
          }
          if (truncated) {
            output.write("Note: session listing was truncated at the scan limit.\n");
          }
          if (skipped.length > 0) {
            output.write(`Skipped ${skipped.length} invalid or incompatible session file(s):\n`);
            for (const item of skipped) {
              output.write(`  - ${escapeTerminalControls(item.id)}: ${escapeTerminalControls(item.reason)}\n`);
            }
          }
        } catch (error) {
          output.write(`Could not list sessions: ${formatSessionError(error)}\n`);
        }
        continue;
      }

      if (message === "/rename" || message.startsWith("/rename ")) {
        const rawTitle = message.slice("/rename".length).trim();
        if (!rawTitle) {
          output.write("Usage: /rename <title>\n");
          continue;
        }
        const previousTitle = agent.sessionTitle;
        let updatedTitle: string;
        try {
          updatedTitle = agent.renameSession(rawTitle);
        } catch (error) {
          output.write(`Could not rename session: ${formatSessionError(error)}\n`);
          continue;
        }
        if (sessionStore) {
          try {
            await sessionStore.save(agent.getSessionSnapshot());
            currentSessionPersisted = true;
            dirty = false;
          } catch (error) {
            try {
              agent.renameSession(previousTitle);
            } catch {
              // Keep the original title if rollback fails unexpectedly.
            }
            output.write(
              `Could not save renamed session: ${formatSessionError(error)}. Title was not changed.\n`,
            );
            continue;
          }
        }
        output.write(`Renamed session ${agent.sessionId}: ${escapeTerminalControls(updatedTitle)}.\n`);
        continue;
      }

      if (message === "/delete" || message.startsWith("/delete ")) {
        if (!sessionStore) {
          output.write("Session persistence is not configured.\n");
          continue;
        }
        const rawArg = message.slice("/delete".length).trim();
        if (!rawArg || /\s/.test(rawArg)) {
          output.write("Usage: /delete <session-id>\n");
          continue;
        }
        try {
          const resolvedId = await sessionStore.resolveId(rawArg);
          if (resolvedId === agent.sessionId) {
            output.write(
              "Cannot delete the currently active session. Start /new or /resume another session first.\n",
            );
            continue;
          }
          let promptLabel: string;
          try {
            const target = await sessionStore.load(resolvedId);
            promptLabel = `Delete session ${resolvedId} ("${escapeTerminalControls(target.title)}")? [y/N]: `;
          } catch (error) {
            if (
              error instanceof SessionStoreError &&
              (error.code === "CORRUPTED" ||
                error.code === "INCOMPATIBLE_SCHEMA" ||
                error.code === "TOO_LARGE")
            ) {
              promptLabel = `Delete unreadable session ${resolvedId} (${formatSessionError(error)})? [y/N]: `;
            } else {
              throw error;
            }
          }
          const confirmed = await confirmAction(promptLabel);
          if (!confirmed) {
            output.write("Delete cancelled.\n");
            continue;
          }
          await sessionStore.delete(resolvedId);
          output.write(`Deleted session ${resolvedId}.\n`);
        } catch (error) {
          output.write(`Could not delete session: ${formatSessionError(error)}\n`);
        }
        continue;
      }

      if (message === "/resume" || message.startsWith("/resume ")) {
        if (!sessionStore) {
          output.write("Session persistence is not configured.\n");
          continue;
        }
        const rawArg = message.slice("/resume".length).trim();
        if (!rawArg || /\s/.test(rawArg)) {
          output.write("Usage: /resume <session-id>\n");
          continue;
        }
        try {
          const resolvedId = await sessionStore.resolveId(rawArg);
          if (resolvedId === agent.sessionId) {
            output.write(`Already in session ${resolvedId}.\n`);
            continue;
          }
          const stored = await sessionStore.load(resolvedId);
          const saved = await persistCurrentSession(false);
          if (!saved) {
            output.write("Keeping the current session active because it could not be saved.\n");
            continue;
          }
          agent.loadSession(stored);
          currentSessionPersisted = true;
          dirty = false;
          const messageCount = stored.messages.filter((item) => item.role !== "system").length;
          output.write(
            `Resumed session ${stored.id}: ${escapeTerminalControls(stored.title)} (${messageCount} msgs).\n`,
          );
          if (stored.provider && stored.provider !== provider.id) {
            output.write(
              `Note: this session was created with ${stored.provider}; continuing with ${provider.id}.\n`,
            );
          } else if (stored.model && stored.model !== provider.model) {
            output.write(
              `Note: this session was created with model ${escapeTerminalControls(stored.model)}; continuing with ${escapeTerminalControls(provider.model)}.\n`,
            );
          }
          if (
            stored.workspaceRoot &&
            normalizedCurrentWorkspace &&
            resolve(stored.workspaceRoot) !== normalizedCurrentWorkspace
          ) {
            output.write(
              `Note: this session was created for workspace ${escapeTerminalControls(stored.workspaceRoot)}.\n`,
            );
          }
        } catch (error) {
          output.write(`Could not resume session: ${formatSessionError(error)}\n`);
        }
        continue;
      }

      if (message === "/new" || message.startsWith("/new ")) {
        if (message !== "/new") {
          output.write("Usage: /new\n");
          continue;
        }
        const saved = await persistCurrentSession(false);
        if (!saved) {
          output.write("Keeping the current session active because it could not be saved.\n");
          continue;
        }
        try {
          const newId = agent.newSession();
          currentSessionPersisted = false;
          dirty = false;
          output.write(`Started new session ${newId}.\n`);
        } catch (error) {
          output.write(`Could not start a new session: ${formatSessionError(error)}\n`);
        }
        continue;
      }

      if (message === "/clear" || message.startsWith("/clear ")) {
        if (message !== "/clear") {
          output.write("Usage: /clear\n");
          continue;
        }
        if (agent.hasConversationContent()) {
          const confirmed = await confirmAction("Clear the current conversation? [y/N]: ");
          if (!confirmed) {
            output.write("Clear cancelled.\n");
            continue;
          }
        }
        try {
          agent.clear();
        } catch (error) {
          output.write(`Could not clear session: ${formatSessionError(error)}\n`);
          continue;
        }
        dirty = currentSessionPersisted;
        if (currentSessionPersisted) {
          const saved = await persistCurrentSession(true);
          if (!saved) {
            output.write("Conversation cleared in memory, but the saved session could not be updated.\n");
            continue;
          }
        }
        output.write("Conversation cleared.\n");
        continue;
      }

      const controller = new AbortController();
      activeController = controller;
      output.write("FORGE> ");

      try {
        const result = await agent.runTask(
          message,
          {
            onText: (text) => output.write(text),
            onToolCall: (call) => output.write(`\n[calling ${call.name}]\n`),
            onToolResult: (result) => {
              const rendered = renderGitToolResult(result, (output as Writable & { columns?: number }).columns ?? 80);
              if (rendered !== null) output.write(rendered);
            },
            requestApproval,
          },
          controller.signal,
        );
        dirty = true;
        await persistCurrentSession(true);
        if (result.status === "iteration_limit") {
          output.write("\nAgent stopped at its iteration limit. Try asking for a narrower task.\n");
        } else {
          output.write("\n");
        }
      } catch (error) {
        if (controller.signal.aborted) {
          output.write("\nTurn cancelled.\n");
        } else {
          output.write(`\n${provider.formatError(error)}\n`);
        }
      } finally {
        if (activeController === controller) activeController = undefined;
      }
    }
  } finally {
    await persistCurrentSession(false);
    terminal.close();
    output.write("Goodbye!\n");
  }
}
