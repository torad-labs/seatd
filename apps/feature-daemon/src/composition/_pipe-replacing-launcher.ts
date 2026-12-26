import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { Rig } from "./_pipe-inbox-rig.ts";
import { SEAT } from "./_pipe-seat-world.ts";

/* A pipe seat's launcher that replaces its program, as the inbox tests drive it: what it reports, and what it asks. */

const TARGET_A = { childId: "child-a", cancelScope: "scope-a" };
const TARGET_B = { childId: "child-b", cancelScope: "scope-b" };
const TARGET_C = { childId: "child-c", cancelScope: "scope-c" };
const FIRST_REPLACED_PID = 7200;
const SECOND_REPLACED_PID = 7201;

function reportReplacing(
  rig: Rig,
  replacement: number,
  keeps: { readonly keepsConversation?: true } = {},
): void {
  const reported = rig.again.next.seats.pipes.report(SEAT, {
    token: rig.token,
    event: { kind: "replacing", ...keeps },
    replacement,
  });
  if (!reported.ok) {
    throw new Error(reported.error);
  }
}

function reportReplaced(rig: Rig, pid: number, replacement: number, conversationSince?: number): void {
  rig.again.next.pids.run(pid);
  const reported = rig.again.next.seats.pipes.report(SEAT, {
    token: rig.token,
    event: { kind: "replaced", pid, conversationSince },
    replacement,
  });
  if (!reported.ok) {
    throw new Error(reported.error);
  }
}

function askLauncher(
  rig: Rig,
  target: PipeTarget,
  options: {
    readonly written?: string;
    readonly unwritten?: string;
    readonly unwrittenReason?: string;
    readonly replacement?: number;
  },
): ReturnType<Rig["again"]["next"]["seats"]["pipes"]["inputs"]["take"]> {
  return rig.again.next.seats.pipes.inputs.take(SEAT, {
    token: rig.token,
    written: options.written,
    unwritten: options.unwritten,
    unwrittenReason: options.unwrittenReason,
    ...target,
    replacement: options.replacement,
  });
}

const KEEPS = { keepsConversation: true } as const;

/** The launcher's ask is handed the message, pinned to the child that asked, and acknowledges it. */
async function takesMessage(
  rig: Rig,
  target: PipeTarget,
  replacement: number,
  tick: () => Promise<void>,
): Promise<string> {
  const asking = askLauncher(rig, target, { replacement });
  const sending = tick();
  const taken = await asking;
  if (!taken.ok || taken.value === undefined) {
    throw new Error("the launcher was handed no line");
  }
  const acking = askLauncher(rig, target, { written: taken.value.id, replacement });
  await sending;
  rig.again.next.clock.advance(PIPE_HOLD_MS);
  await acking;
  return taken.value.line;
}

export {
  askLauncher,
  FIRST_REPLACED_PID,
  KEEPS,
  reportReplaced,
  reportReplacing,
  SECOND_REPLACED_PID,
  TARGET_A,
  TARGET_B,
  TARGET_C,
  takesMessage,
};
