import { activityHistoryCommand } from "../commands/activity-history.handler.ts";
import { capacityWaitCommand } from "../commands/capacity-wait.handler.ts";
import { captureCommand } from "../commands/capture.handler.ts";
import {
  readScreenCommand,
  readStyledScreenCommand,
  seatInfoCommand,
  seatProcessCheckCommand,
  statusCommand,
  whoamiCommand,
} from "../commands/inspect.handler.ts";
import { listCommand } from "../commands/list.handler.ts";
import { resolveCommand } from "../commands/resolve.handler.ts";
import { seatUsageCommand } from "../commands/seat-usage.handler.ts";
import { waitCommand } from "../commands/wait.handler.ts";
import type { CommandContext } from "./command-context.types.ts";
import type { ParsedCommand } from "./command-line.policy.ts";

/** The commands that read what a seat or the daemon shows, and change nothing. */
const INSPECTION_NAMES = [
  "capture",
  "list",
  "seatUsage",
  "activityHistory",
  "status",
  "seatInfo",
  "seatProcessCheck",
  "readStyledScreen",
  "readScreen",
  "wait",
  "whoami",
  "resolve",
] as const;

export type InspectionCommand = Extract<ParsedCommand, { readonly name: (typeof INSPECTION_NAMES)[number] }>;

export function isInspectionCommand(command: ParsedCommand): command is InspectionCommand {
  const names: readonly string[] = INSPECTION_NAMES;
  return names.includes(command.name);
}

export function runInspection(command: InspectionCommand, context: CommandContext): Promise<number> {
  switch (command.name) {
    case "capture":
      return captureCommand(command, context);
    case "list":
      return listCommand(command, context);
    case "seatUsage":
      return seatUsageCommand(command, context);
    case "activityHistory":
      return activityHistoryCommand(command, context);
    case "status":
      return statusCommand(command, context);
    case "seatInfo":
      return seatInfoCommand(command, context);
    case "seatProcessCheck":
      return seatProcessCheckCommand(command, context);
    case "readStyledScreen":
      return readStyledScreenCommand(command, context);
    case "readScreen":
      return readScreenCommand(command, context);
    case "wait":
      if ("isCapacity" in command) {
        return capacityWaitCommand(command, context);
      }
      return waitCommand(command, context);
    case "whoami":
      return whoamiCommand(context);
    case "resolve":
      return resolveCommand(command, context);
    default: {
      const unreachable: never = command;
      throw new Error(`An unknown inspection command reached the dispatcher: ${JSON.stringify(unreachable)}`);
    }
  }
}
