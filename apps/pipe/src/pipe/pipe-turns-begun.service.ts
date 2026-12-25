import { uuidOfUserLine } from "./pipe-open-turn.policy.ts";
import type { ModelSwitchController, PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { tellSeatd } from "./pipe-turns-control.service.ts";

/*
 * Which of seatd's messages the program began. seatd reads the program's transcript for what became of a message, and
 * the program writes a command it runs itself, as `/compact`, there only once it is over: until then the message
 * would look as if it still waited. The program says on its output when it begins each message, so the launcher tells
 * seatd at once. seatd keeps that word in memory, so each time the seat is registered again, as after a restart of
 * seatd, it is told of every message the program began and has not said is over: also of one that began meanwhile.
 */

/** What tells of each message the running program says it began or is done with. */
interface BegunMessages {
  onMessageSaid(listener: (uuid: string, state: "begun" | "over") => void): void;
}

/** Tells seatd of each of its messages that began. The answer is told each line of seatd's before it goes in. */
function watchBegun(
  deps: Pick<PipeRunDeps, "err">,
  asking: {
    readonly registration: Registration;
    readonly program: Pick<ModelSwitchController, "childId" | "cancelScope" | "replacement">;
    readonly begunMessages?: BegunMessages | undefined;
  },
): (line: string) => void {
  const given = new Set<string>();
  const running = new Set<string>();
  const tell = (uuid: string): void => {
    void tellSeatd(asking, { begunMessage: uuid }).catch((error: unknown) => {
      deps.err(`seatd-pipe: telling seatd a message began failed: ${String(error)}`);
    });
  };
  asking.begunMessages?.onMessageSaid((uuid: string, state: "begun" | "over"): void => {
    const isNew = given.delete(uuid);
    if (state === "over") {
      running.delete(uuid);
    } else if (isNew) {
      running.add(uuid);
      tell(uuid);
    }
  });
  const { registration } = asking;
  const { onRegistered } = registration;
  registration.onRegistered = (): void => {
    onRegistered?.();
    for (const uuid of running) {
      tell(uuid);
    }
  };
  return (line: string): void => {
    const uuid = uuidOfUserLine(line);
    if (uuid !== undefined) {
      given.add(uuid);
    }
  };
}

export type { BegunMessages };
export { watchBegun };
