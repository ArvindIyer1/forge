import { z } from "zod";
import { applyFileChange, prepareDelete } from "./file-changes.js";
import type { Tool } from "./types.js";

const argumentsSchema = z.object({
  path: z.string().min(1).max(4096),
}).strict();

export const deleteFileTool: Tool<z.infer<typeof argumentsSchema>> = {
  name: "delete_file",
  description: "Delete an existing UTF-8 text file inside the workspace after explicit user approval.",
  schema: argumentsSchema,
  async execute(args, context) {
    context.signal?.throwIfAborted();
    const proposal = await prepareDelete(context.workspace, args.path);
    context.signal?.throwIfAborted();
    if (!context.requestApproval) throw new Error("File change approval is not configured.");
    const decision = await context.requestApproval(proposal, context.signal);
    context.signal?.throwIfAborted();
    if (decision !== "approved") return { status: "rejected", path: proposal.path, operation: proposal.operation };
    const applied = await applyFileChange(context.workspace, proposal, context.signal);
    context.changeAttribution?.recordApplied(applied.path, applied.operation, applied.evidence, proposal.expected);
    return { status: "approved", path: applied.path, operation: applied.operation, bytesDeleted: applied.bytesDeleted ?? 0 };
  },
};
