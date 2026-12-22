import { expect, test } from "bun:test";
import { createProcessFactsMemory } from "@seatd/host/process-facts.memory";
import { parseProcessStart } from "@seatd/host/process-start";
import { translatedSeatdsIn } from "./diagnostics-host.adapter.ts";

/* Which running programs doctor names as an Intel seatd: this user's, seatd's own, and translated. */

test("names this user's translated seatd programs, not itself, native ones, other programs or other users'", () => {
  const processes = createProcessFactsMemory();
  const start = parseProcessStart("1000");
  if (start === undefined) {
    throw new Error("no start");
  }
  const put = (
    pid: number,
    command: string,
    holds: { readonly isTranslated: boolean; readonly isOtherUser?: boolean },
  ): void =>
    processes.put(
      {
        pid,
        start,
        parent: 1,
        group: pid,
        terminal: 0,
        foregroundGroup: 0,
        isSessionLeader: false,
        cpuTicks: 0,
        run: "sleeping",
        command,
      },
      holds,
    );
  const others = Array.from({ length: 6 }, (_, index) => process.pid + index + 1);
  const [daemon = 0, pipe = 0, native = 0, git = 0, foreign = 0] = others;
  put(process.pid, "seatd", { isTranslated: true });
  put(daemon, "seatd", { isTranslated: true });
  put(pipe, "seatd-pipe", { isTranslated: true });
  put(native, "seatd", { isTranslated: false });
  put(git, "git", { isTranslated: true });
  put(foreign, "seatd", { isTranslated: true, isOtherUser: true });

  expect(translatedSeatdsIn(processes)).toEqual([daemon, pipe]);
});
