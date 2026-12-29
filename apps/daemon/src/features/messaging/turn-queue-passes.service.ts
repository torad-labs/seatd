import { forgetOver } from "./turn-queue-rebuild.service.ts";
import type {
  AnsweredMessage,
  AnsweringState,
  InboxFollower,
  TurnQueue,
} from "./turn-queue-state.service.ts";

/** What both turn queues keep to run one pass at a time over their messages. */
interface PassingState extends AnsweringState {
  busy: Promise<void> | undefined;
  isDirty: boolean;
  isReady(): boolean;
}

/** A queue's own pass, and what the log says when one raises an error. */
interface QueuePass<State> {
  readonly failure: string;
  run(state: State): Promise<void>;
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
  try {
    await pass.run(state);
  } catch (error) {
    state.logger.error(pass.failure, { seat: state.seat, error });
  }
  if (state.isDirty) {
    await runUntilQuiet(state, pass);
  } else {
    state.busy = undefined;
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
export { sharedCalls, startPass };
