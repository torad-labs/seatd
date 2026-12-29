import type { TimerId } from "#kernel/clock.port.ts";
import { forgetOver } from "./turn-queue-rebuild.service.ts";
import type {
  AnsweredMessage,
  AnsweringState,
  InboxFollower,
  TurnQueue,
} from "./turn-queue-state.service.ts";

const RETRY_MS = 1000;

function cancelDeadline(state: PassingState): void {
  if (state.deadline !== undefined) {
    state.clock.clearTimer(state.deadline);
    state.deadline = undefined;
  }
}

/** What both turn queues keep to run one pass at a time over their messages. */
interface PassingState extends AnsweringState {
  busy: Promise<void> | undefined;
  isDirty: boolean;
  isEnded: boolean;
  deadline: TimerId | undefined;
  isReady(): boolean;
}

/** A queue's own pass, and what the log says when one raises an error. */
interface QueuePass<State> {
  readonly failure: string;
  run(state: State): Promise<void>;
  /** How long until the messages need another look; infinite when only an event can change them. */
  nextDelay(state: State): number;
}

/**
 * One pass, again while something asked for another meanwhile. The last look for that and the end of `busy` are one
 * step, so nothing asked for in between is missed.
 */
async function runUntilQuiet<State extends PassingState>(
  state: State,
  pass: QueuePass<State>,
): Promise<void> {
  state.isDirty = false;
  let delay: number;
  try {
    await pass.run(state);
    delay = pass.nextDelay(state);
  } catch (error) {
    delay = RETRY_MS;
    state.logger.error(pass.failure, { seat: state.seat, error });
  }
  if (state.isDirty && !state.isEnded) {
    await runUntilQuiet(state, pass);
  } else {
    state.busy = undefined;
    if (!state.isEnded && state.isReady() && Number.isFinite(delay)) {
      state.deadline = state.clock.setTimer(delay, (): void => {
        state.deadline = undefined;
        if (!state.isEnded && state.isReady()) {
          startPass(state, pass);
        }
      });
    }
  }
}

/**
 * Starts a pass unless one is running, in which case the running pass looks again when it ends. Nothing here
 * rejects: a pass that throws is logged and the messages wait for the next look.
 */
function startPass<State extends PassingState>(state: State, pass: QueuePass<State>): void {
  if (state.busy !== undefined) {
    state.isDirty = true;
    return;
  }
  cancelDeadline(state);
  // Publish ownership before a pass can synchronously trigger a new input notification.
  const done = Promise.withResolvers<void>();
  state.busy = done.promise;
  void runUntilQuiet(state, pass).then(done.resolve, done.reject);
}

/** What both queues do alike for the connections and the daemon that hold them; `kick` starts the queue's own pass. */
function sharedCalls<Message extends AnsweredMessage>(
  state: PassingState & { readonly messages: Message[]; readonly byId: Map<string, Message> },
  kick: () => void,
): Pick<TurnQueue, "drop" | "tick" | "forgetOver" | "settled"> {
  return {
    drop: (follower: InboxFollower): void => {
      state.seatFollowers.delete(follower);
      for (const message of state.messages) {
        message.followers.delete(follower);
      }
    },
    tick: (): void => {
      if (state.isReady()) {
        kick();
      }
    },
    forgetOver: (cutoff: number): void => forgetOver(state, cutoff),
    settled: async (): Promise<void> => {
      await state.busy;
    },
  };
}

export type { QueuePass };
export { cancelDeadline, RETRY_MS, sharedCalls, startPass };
