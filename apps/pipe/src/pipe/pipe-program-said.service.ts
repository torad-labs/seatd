import { authoritativeSessionIdFromJsonLine, sessionIdFromJsonLine } from "./pipe-control-replay.policy.ts";
import { createModeSaidBuffer, type ModeSaidBuffer } from "./pipe-mode-said.service.ts";
import type { SessionIdSaid } from "./pipe-relay.types.ts";
import { createRunningWork, type RunningWork } from "./pipe-running-work.service.ts";

/*
 * What the program whose output the launcher relays has said of itself: the conversation it is on, its permission
 * mode, and what it runs beside its turns. Each word counts for that program only: a replacement starts with nothing
 * said, but the conversation learned stays the session's.
 */

interface ProgramSaid extends Pick<ModeSaidBuffer, "take"> {
  /** Reads a line for the conversation and the mode, before anything acts on it. */
  note(line: string): void;
  /** Reads a line for what runs, once the turn it belongs to is read, and tells of a change. */
  noteWork(line: string): void;
  sessionId(): string | undefined;
  takeSessionId(): SessionIdSaid | undefined;
  readonly runningWork: RunningWork["now"];
  /** The program has been replaced: what its draining output says of its mode and its work counts no more. */
  end(): void;
  /** A program's own output begins. */
  restart(): void;
}

function createProgramSaid(options: {
  readonly initialSessionId: string | undefined;
  readonly onWorkChanged: (() => void) | undefined;
}): ProgramSaid {
  const mode = createModeSaidBuffer();
  const work = createRunningWork();
  let learnedSessionId = options.initialSessionId;
  let sessionIdSaid: string | undefined;
  let priorSessionIds = new Set<string>();
  const forgetSession = (): void => {
    sessionIdSaid = undefined;
    priorSessionIds = new Set();
  };
  const noteSession = (line: string): void => {
    const authoritative = authoritativeSessionIdFromJsonLine(line);
    if (authoritative === undefined) {
      learnedSessionId ??= sessionIdFromJsonLine(line);
      return;
    }
    if (sessionIdSaid !== undefined && sessionIdSaid !== authoritative) {
      priorSessionIds.add(sessionIdSaid);
    }
    priorSessionIds.delete(authoritative);
    learnedSessionId = authoritative;
    sessionIdSaid = authoritative;
  };
  return {
    note: (line: string): void => {
      noteSession(line);
      mode.note(line);
    },
    noteWork: (line: string): void => {
      if (work.note(line)) {
        options.onWorkChanged?.();
      }
    },
    take: mode.take,
    sessionId: (): string | undefined => learnedSessionId,
    takeSessionId: (): SessionIdSaid | undefined => {
      if (sessionIdSaid === undefined) {
        return undefined;
      }
      const said: SessionIdSaid = { id: sessionIdSaid, priorIds: priorSessionIds };
      forgetSession();
      return said;
    },
    runningWork: work.now,
    end: (): void => {
      mode.end();
      work.end();
    },
    restart: (): void => {
      forgetSession();
      mode.restart();
      work.restart();
    },
  };
}

export type { ProgramSaid };
export { createProgramSaid };
