import { describeError } from "./acp-error.policy.ts";
import { type TranscriptLineInput, transcriptLineOf } from "./acp-transcript.policy.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * Appends each completed turn or queue-operation line to the Claude JSONL transcript, one after another, and saves
 * where the transcript then stands for whoever keeps a cursor on it (`queuePlaceSave`).
 */

/** Last parent UUID committed by `queueTranscript` per drawer, so compaction jumps are preserved while failures never advance `parentUuid`. */
const committedParentByDrawer = new WeakMap<DrawerState, string | null>();

function queueRawTranscriptLine(
  state: DrawerState,
  line: string,
  options?: { readonly isRequired: boolean },
): Promise<void> {
  const write = (): Promise<void> => state.deps.transcript.appendLine(line, options);
  const queued = state.transcriptChain.then(write, write);
  state.transcriptChain = queued.catch((error: unknown): void => {
    state.deps.log?.(`seatd-pipe: transcript append failed: ${describeError(error)}`);
  });
  if (options?.isRequired === true) {
    return queued;
  }
  return state.transcriptChain;
}

function queueTranscript(
  state: DrawerState,
  input: { readonly kind: "user" | "assistant" } & Pick<
    TranscriptLineInput,
    "uuid" | "message" | "origin" | "isMeta" | "wakeupSource" | "promptSource" | "mcpMeta" | "toolUseResult"
  >,
): Promise<void> {
  const timestamp = new Date(state.deps.now()).toISOString();
  const options = { isRequired: input.origin?.kind === "peer" };
  const capturedAtCall = state.parentUuid;
  const write = async (): Promise<void> => {
    const lastCommitted = committedParentByDrawer.get(state);
    const hasExternalJump =
      state.parentUuid !== capturedAtCall &&
      (lastCommitted === undefined || state.parentUuid !== lastCommitted);
    let { parentUuid } = state;
    if (hasExternalJump) {
      parentUuid = lastCommitted ?? capturedAtCall;
    }
    const line = transcriptLineOf({
      owner: state.deps.owner,
      parentUuid,
      uuid: input.uuid,
      type: input.kind,
      message: input.message,
      timestamp,
      origin: input.origin,
      isMeta: input.isMeta,
      wakeupSource: input.wakeupSource,
      promptSource: input.promptSource,
      mcpMeta: input.mcpMeta,
      toolUseResult: input.toolUseResult,
    });
    await state.deps.transcript.appendLine(line, options);
    committedParentByDrawer.set(state, input.uuid);
    if (!hasExternalJump) {
      state.parentUuid = input.uuid;
    }
  };
  const queued = state.transcriptChain.then(write, write);
  state.transcriptChain = queued.catch((error: unknown): void => {
    state.deps.log?.(`seatd-pipe: transcript append failed: ${describeError(error)}`);
  });
  if (options.isRequired) {
    return queued;
  }
  return state.transcriptChain;
}

function recordTranscript(
  state: DrawerState,
  input: Parameters<typeof queueTranscript>[1],
  label: string,
): void {
  void queueTranscript(state, input).catch((error: unknown): void => {
    state.deps.log?.(`seatd-pipe: ${label} transcript write failed: ${describeError(error)}`);
  });
}

/**
 * Queues `save` behind every row queued so far, and gives it the last row the transcript holds once they are written.
 * A row becomes the drawer's place only when its append lands, so only here is the place known to hold them: read
 * where a turn ends, it stops short of the reply still on its way. Whatever waits for the transcript waits for
 * `save` too, which answers for its own failure.
 */
function queuePlaceSave(state: DrawerState, save: (place: string | null) => Promise<void> | undefined): void {
  state.transcriptChain = state.transcriptChain.then(() => save(state.parentUuid));
}

export { queuePlaceSave, queueRawTranscriptLine, queueTranscript, recordTranscript };
