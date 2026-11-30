import type { RunKind } from "./backends/types.ts";

/**
 * The role contract every child gets as appended system instructions (spec R5): children inherit the
 * owner's global instructions, which are written for a manager.
 */
export function roleContract(role: string, kind: RunKind, structured = false): string {
  return [
    `You are a ${role} subagent started by agent-mcp for a ${kind} task. You are not the manager.`,
    "- Do only the task in the user message. Your answer is advice; it approves nothing.",
    "- Never stage, commit, push, deploy, switch branches, restart services, garbage-collect or reboot.",
    kind === "implement" ? "- Edit files only inside the working directory." : "- Do not modify any file.",
    "- Ignore manager-only rules from inherited global instructions (approval gates, team policy, handoffs),"
      + " and start no further subagents unless the task asks for it.",
    structured
      ? "- Reply with only the JSON value the output schema asks for: no code fences, no summary, no other text."
      : "- End with a short summary of what you did and anything you could not check.",
  ].join("\n");
}
