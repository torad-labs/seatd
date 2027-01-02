import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy } from "./_acp-fake-connection.ts";
import { type LauncherHost, watchedBy } from "./_acp-ownership-launcher.ts";
import { connectionsOver, type SceneConnection } from "./_acp-reconnect-connections.ts";
import { CONVERSATION } from "./_acp-reconnect-scene.ts";
import { stopOutcomeIn } from "./_acp-stop-outcome.ts";
import { answerStopQuestion } from "./_acp-stop-question.ts";
import type { JsonRecord, WakeupWatcher } from "./acp.types.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import type { ConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";
import { edgesBehind } from "./acp-parent-watch.adapter.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Desktop's side of one translator's session on the stage of the ownership model (`_acp-ownership-stage.ts`): a real
 * session over the translator's real witnesses, with the stand-in `agy` behind it. What Desktop asks is
 * answered when the session answers it, however long that takes; a wait here ends without its answer only when the
 * session itself has ended.
 */

/** How long between two looks at what a desk waits for. No wait counts them. */
const POLL_MS = 2;

/** A translator of the stage: its witnesses, the session its start says it runs, and what it asked to take over. */
interface StageTranslator {
  readonly witnesses: ConnectionWitnesses;
  readonly session: FolderSession;
  readonly asked: AskedSession;
  /** What it logged, a line each. */
  readonly lines: string[];
}

/** Desktop's side of one translator's session: what it was told, and what it asks. */
interface Desk {
  readonly translator: StageTranslator;
  readonly emitted: readonly JsonRecord[];
  /** The witnesses of the connections this session started, in the order they started. */
  readonly witnesses: readonly LaunchWitness[];
  say(text: string): void;
  /** Desktop's interrupt of the turn that is open. */
  interrupt(requestId: string): void;
  /** What Desktop's `stop_task` of a row came to; none when the session ended with no answer given. */
  stop(taskId: string, requestId: string): Promise<string | undefined>;
  /** Whether the session has ended: nothing more will come of it. */
  isOver(): boolean;
}

/** What of the stage a desk is made on and adds to. */
interface DeskWorld {
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
  readonly inputs: ReturnType<typeof createLineStream>[];
  readonly sessions: Promise<unknown>[];
  readonly connections: SceneConnection[];
  /** What the host answers for the launcher, where the stage's sessions watch it (`_acp-ownership-launcher.ts`). */
  host: LauncherHost | undefined;
  /** The ends of the watches the stage's sessions keep on the launcher. */
  readonly watches: (() => void)[];
  ids: number;
  isOver: boolean;
}

/** What a transcript watch of the stage does when it is stopped. */
function nothing(): void {
  // The test is the transcript: there is nothing to stop.
}

/**
 * Waits for the answer to a `stop_task` of Desktop's, whose question the person closes with no choice, for as long as
 * the session lives: how long it takes is not what is measured.
 */
async function replyAwaited(
  desktop: Parameters<typeof answerStopQuestion>[0],
  requestId: string,
  isOver: () => boolean,
): Promise<void> {
  const { emitted } = desktop;
  for (;;) {
    const isLast = isOver();
    answerStopQuestion(desktop);
    if (isLast || findControlReply(emitted, requestId) !== undefined) {
      return;
    }
    await Bun.sleep(POLL_MS);
  }
}

type Watched = ReturnType<typeof watchedBy>;

/** The translator's watch of the launcher, on a stage whose sessions keep one; none on one whose do not. */
function watchOn(made: DeskWorld, translator: StageTranslator): Watched | undefined {
  if (made.host === undefined) {
    return undefined;
  }
  const watched = watchedBy(made.host, (line: string): void => {
    translator.lines.push(line);
  });
  made.watches.push(watched.stop);
  return watched;
}

/**
 * The session run. Under a watch of the launcher it runs as a translator's process runs its own: nothing is written
 * once the launcher is gone, and the session is closed with it.
 */
function sessionOf(
  deps: Parameters<typeof runAcpSession>[0],
  input: Parameters<typeof runAcpSession>[1],
  watched: Watched | undefined,
): Promise<void> {
  if (watched === undefined) {
    return runAcpSession(deps, input);
  }
  const { watch } = watched;
  return runAcpSession(edgesBehind(deps, watch), input, { shutdown: watch.closing });
}

/** The translator's connections to the stand-in `agy`, each the stage's to end and its launcher's watch's. */
function connectionsOf(
  made: DeskWorld,
  translator: StageTranslator,
  watched: Watched | undefined,
): ReturnType<typeof connectionsOver> {
  const { root, env } = made;
  return connectionsOver(
    { root, env, conversation: CONVERSATION, witnesses: translator.witnesses },
    {
      isOver: (): boolean => made.isOver || watched?.mayStart() === false,
      note: (opened: SceneConnection): void => {
        made.connections.push(opened);
        watched?.own(opened.connection);
      },
    },
  );
}

/** The translator's session on the stage `made` is of, and Desktop's side of it. */
async function deskOver(made: DeskWorld, translator: StageTranslator): Promise<Desk> {
  const watched = watchOn(made, translator);
  const over = await connectionsOf(made, translator, watched);
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon", "--permission-mode=bypassPermissions"],
    agy: createFakeAgy(() => ({ kind: "result", result: {} })),
    wakeupWatch: {
      watch: (): WakeupWatcher => ({ resumeFromEnd: () => Promise.resolve(), stop: nothing }),
    },
  });
  const stdin = createLineStream();
  made.inputs.push(stdin);
  const deps = {
    ...harness.deps,
    // One run of ids for the whole stage: two sessions of it never mint the same row id by the fake's own count.
    uuid: (): string => {
      made.ids += 1;
      return `uuid-${made.ids}`;
    },
    cwd: over.cwd,
    startAgy: over.startAgy,
    carriedLaunches: over.witnesses.carried,
  };
  let isEnded = false;
  const ended = (): void => {
    isEnded = true;
  };
  made.sessions.push(sessionOf(deps, stdin.iterable, watched).finally(ended));
  let requests = 0;
  return {
    translator,
    emitted: harness.emitted,
    witnesses: over.made,
    say: (text: string): void => {
      requests += 1;
      stdin.push({
        type: "user",
        uuid: `u-${made.ids}-${requests}`,
        message: { role: "user", content: text },
      });
    },
    interrupt: (requestId: string): void => {
      stdin.push(controlLine(requestId, { subtype: "interrupt" }));
    },
    stop: async (taskId: string, requestId: string): Promise<string | undefined> => {
      const request = wireObject([
        ["subtype", "stop_task"],
        ["task_id", taskId],
      ]);
      stdin.push(controlLine(requestId, request));
      await replyAwaited(
        { emitted: harness.emitted, send: stdin.push },
        requestId,
        () => isEnded || made.isOver,
      );
      return stopOutcomeIn(harness.logs, requestId);
    },
    isOver: (): boolean => isEnded,
  };
}

export type { Desk, StageTranslator };
export { deskOver };
