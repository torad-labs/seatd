import { uuidOfUserLine } from "./pipe-open-turn.policy.ts";
import type { ModelSwitchController, PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { tellSeatd } from "./pipe-turns-control.service.ts";

/*
 * Which of seatd's messages the program began. seatd reads the program's transcript for what became of a message, and
 * the program writes a command it runs itself, as `/compact`, there only once it is over: until then the message
 * would look as if it still waited. The program says on its output when it begins each message, so the launcher tells
 * seatd at once. A word that is lost costs nothing but the wait for the record.
 */

/** What tells of each message the running program says it began. */
interface BegunMessages {
  onMessageBegun(listener: (uuid: string) => void): void;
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
  asking.begunMessages?.onMessageBegun((uuid: string): void => {
    if (given.delete(uuid)) {
      void tellSeatd(asking, { begunMessage: uuid }).catch((error: unknown) => {
        deps.err(`seatd-pipe: telling seatd a message began failed: ${String(error)}`);
      });
    }
  });
  return (line: string): void => {
    const uuid = uuidOfUserLine(line);
    if (uuid !== undefined) {
      given.add(uuid);
    }
  };
}

export type { BegunMessages };
export { watchBegun };
