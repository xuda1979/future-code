interface GoalInputCommand {
  value: unknown;
  mode: string;
  isMeta?: boolean;
  origin?: unknown;
}

/** Read original dispatch provenance, before slash expansion creates visible
 * user-shaped metadata. Scheduled/model/notification messages are not human
 * steering, even when their expanded messages look like a human turn. */
export function trustedGoalInputs(commands: readonly GoalInputCommand[]): string[] {
  return commands.flatMap(command => {
    if (command.mode !== "prompt" || command.isMeta || command.origin !== undefined) return [];
    if (typeof command.value === "string") return [command.value];
    if (!Array.isArray(command.value) || command.value.length === 0 ||
      !command.value.every(block => block?.type === "text" && typeof block.text === "string")) return [];
    return [command.value.map(block => block.text).join("\n")];
  });
}
