import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { openPipeJournalReader } from "../adapters/host-files/pipe-journal-reader.adapter.ts";
import { pipeOptionsOf } from "../pipe/pipe-options.policy.ts";
import type { PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { launchDriven } from "./pipe-driven-launch.service.ts";

// A proof for this one invocation, not a claim about unsupported capabilities.
// A caller drives its own dialogue and closes stdin after the last reply.
async function checkLivePipe(args: readonly string[], deps: PipeRunDeps): Promise<number> {
  const asked = pipeOptionsOf(["--stream-v2", ...args]);
  if (
    typeof asked === "string" ||
    asked.streamV2 === undefined ||
    (asked.adapter === undefined && asked.pipeProfile === undefined && asked.translator === undefined)
  ) {
    deps.err(
      "usage: seatd-pipe --check --v2 NEW_DIR [--adapter NAME | --pipe-profile FILE] [--translator NAME] -- PROGRAM ARGS...",
    );
    return 2;
  }
  const code = await launchDriven(asked, asked.streamV2, deps);
  if (code !== 0) {
    return code;
  }
  const { reader, recovery } = openPipeJournalReader(asked.streamV2);
  const frames = reader.after(0);
  const state = reader.identity();
  if (
    !state.isSealed ||
    state.driverGeneration === 0 ||
    state.driverGeneration !== state.child ||
    recovery.truncatedBytes > 0 ||
    frames[0]?.seq !== 1 ||
    frames.some((frame) => frame.kind === "gap")
  ) {
    deps.err("seatd-pipe: incomplete capture or missing adapter readiness");
    return 1;
  }
  if (!validTurns(frames)) {
    deps.err("seatd-pipe: check lacks a confirmed, isolated successful reply for every input");
    return 1;
  }
  const catalog = frames.find((frame) => frame.kind === "catalog");
  const turns = frames.filter((frame) => frame.kind === "fact" && frame.fact === "turnEnded");
  deps.err(
    `seatd-pipe: checked ${catalog?.adapter} generation ${state.driverGeneration}, ${turns.length} turns, ${frames.length} frames`,
  );
  return 0;
}

type Action = Extract<PipeStreamV2Frame, { kind: "action" }>;
type Fact = Extract<PipeStreamV2Frame, { kind: "fact" }>;

function matchingReply(open: Fact, end: Fact): boolean {
  const { reply, contributors, unconfirmed } = end.payload;
  return (
    open.factId !== undefined &&
    end.parents?.includes(open.factId) === true &&
    end.seq > open.seq &&
    end.fact === "turnEnded" &&
    end.evidence !== "inferred" &&
    end.payload.turn === open.payload.turn &&
    end.payload.opener === open.payload.opener &&
    end.payload.status === "succeeded" &&
    typeof reply === "string" &&
    reply.length > 0 &&
    Array.isArray(unconfirmed) &&
    unconfirmed.length === 0 &&
    Array.isArray(contributors) &&
    contributors.length === 0
  );
}

function confirmed(frames: readonly PipeStreamV2Frame[], action: Action): boolean {
  const after = frames.filter(
    (frame) =>
      frame.seq > action.seq &&
      frame.child === action.child &&
      frame.source === action.source &&
      "generation" in frame &&
      frame.generation === action.generation,
  );
  const entered = after.some(
    (frame) =>
      frame.kind === "outcome" &&
      frame.actionId === action.actionId &&
      frame.payload?.sender === action.sender &&
      frame.status === "entered",
  );
  const facts = after.filter((frame) => frame.kind === "fact");
  const opening = facts.find(
    (fact) =>
      fact.fact === "turnOpened" && fact.evidence !== "inferred" && fact.payload.opener === action.actionId,
  );
  return entered && opening !== undefined && facts.some((fact) => matchingReply(opening, fact));
}

function validTurns(frames: readonly PipeStreamV2Frame[]): boolean {
  const catalog = frames.find((frame) => frame.kind === "catalog");
  if (catalog === undefined) {
    return false;
  }
  if (!catalog.interfaces.includes("conversation@1")) {
    return true;
  }
  const actions = frames.filter(
    (frame): frame is Action => frame.kind === "action" && frame.action === "input",
  );
  return actions.length > 0 && actions.every((action) => confirmed(frames, action));
}

export { checkLivePipe, validTurns };
