import type { GroupCaps, GroupSetResult, GroupStatusResult } from "@seatd/protocol/verb-group";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { reportOutcome, viewOf } from "../cli/report.service.ts";
import { groupSetBlock } from "../views/group-caps-view.policy.ts";
import { groupStatusBlock } from "../views/group-status-view.policy.ts";

/**
 * The caps the group's slice holds before a `groupSet`, so a person sees what each cap was; undefined where they
 * cannot be read. Under `--json` nothing is read first, so the call is the one it always was.
 */
async function capsBefore(group: string, context: CommandContext): Promise<GroupCaps | undefined> {
  if (context.report.isJson) {
    return undefined;
  }
  const before = await context.client.groupStatus(group);
  if (!before.ok) {
    return undefined;
  }
  return before.value.caps;
}

/** `seatd groupSet <group> [--memory-high <size>] ...`: sets the caps given and shows each before and after. */
export async function groupSetCommand(
  command: CommandOf<"groupSet">,
  context: CommandContext,
): Promise<number> {
  const before = await capsBefore(command.group, context);
  const outcome = await context.client.groupSet(command.group, { ...command.caps });
  return reportOutcome(context.report, {
    outcome,
    view: (result: GroupSetResult) =>
      viewOf({
        wire: { group: result.group, slice: result.slice, caps: { ...result.caps } },
        out: groupSetBlock({
          result,
          asked: Object.keys(command.caps),
          before,
          look: context.report.looks.out,
        }),
      }),
  });
}

/** `seatd groupStatus <group>`: what the group's slice uses against its caps, and the seats in it. */
export async function groupStatusCommand(
  command: CommandOf<"groupStatus">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.groupStatus(command.group);
  return reportOutcome(context.report, {
    outcome,
    view: (result: GroupStatusResult) =>
      viewOf({
        wire: {
          ...result,
          caps: { ...result.caps },
          seats: result.seats.map((seat) => ({ ...seat })),
        },
        out: groupStatusBlock(result, context.report.looks.out),
      }),
  });
}
