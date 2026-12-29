import { messageOf } from "@seatd/protocol/thrown-error";
import type { WakeupTranscriptStep, WakeupWatcher } from "../../acp/acp.types.ts";
import { stringField } from "../../acp/acp-json.policy.ts";
import type {
  AgentAnswer,
  AgyConnection,
  AgyNews,
  AgyOpened,
  AgyOpening,
  AgyPrompt,
  AgySettings,
  AttachedFile,
  SubagentPlace,
} from "../../acp/agy-connection.types.ts";
import { AgyEndedEarly } from "./agy-ended-early.policy.ts";
import { answerOf, newsOf } from "./agy-news.policy.ts";
import { NewsQueue } from "./agy-news-queue.service.ts";
import { AgyPipe } from "./agy-pipe.service.ts";
import type { AgyEvent, AgyHookRun, AgyPipeDeps } from "./agy-pipe.types.ts";
import { isUnknownConversation } from "./agy-pipe-lines.policy.ts";

/* One session's `agy`, over the driver of its pipe: opened, spoken to, and heard as the session hears any agent. */

type EffortRefusal = Parameters<AgyPipeDeps["onEffortRefused"]>[0];

/** What the connection needs of the machine besides the process itself. */
interface AgyConnectionEdges
  extends Pick<
    AgyPipeDeps,
    "start" | "retryPasswordStore" | "readSignInStamp" | "stopCommands" | "commandEnds" | "log"
  > {
  watch(conversation: string, onStep: (step: WakeupTranscriptStep) => void): WakeupWatcher;
  /** The marks of the instructions the conversation holds since `agy` last compacted it. */
  marksHeld(conversation: string): Promise<readonly string[]>;
  /** Puts a file the person attached where `agy` can read it; answers with its path. */
  saveAttached(file: AttachedFile): string;
}

class AgySession {
  readonly edges: AgyConnectionEdges;
  readonly news = new NewsQueue();
  readonly pipe: AgyPipe;
  watcher: WakeupWatcher | undefined;

  constructor(edges: AgyConnectionEdges) {
    this.edges = edges;
    this.pipe = new AgyPipe(
      {
        ...edges,
        readTranscript: async (): Promise<void> => await this.watcher?.pollNow?.(),
        tell: (event: AgyEvent): void => this.news.push(newsOf(event)),
        onEffortRefused: (refusal: EffortRefusal): void =>
          this.news.push({ kind: "effort_refused", ...refusal }),
        onLost: (): void => this.end(),
      },
      {},
    );
  }

  async open(opening: AgyOpening): Promise<AgyOpened> {
    const { conversation, ...settings } = opening;
    this.pipe.configure(settings);
    try {
      return await this.start(conversation);
    } catch (error: unknown) {
      if (error instanceof AgyEndedEarly) {
        return { kind: "failed", reason: undefined };
      }
      const reason = messageOf(error);
      if (conversation === undefined || !isUnknownConversation(reason)) {
        return { kind: "failed", reason };
      }
    }
    return await this.open({ ...opening, conversation: undefined });
  }

  async start(asked: string | undefined): Promise<AgyOpened> {
    await this.pipe.open(asked);
    const { conversation, model } = this.pipe.runner;
    if (conversation === undefined) {
      throw new Error("agy named no conversation");
    }
    this.watcher = this.edges.watch(conversation, (step) => this.pipe.step(step));
    await this.watcher.resumeFromEnd();
    if (asked !== undefined) {
      this.pipe.intake.held = new Set(await this.edges.marksHeld(conversation));
    }
    return { kind: "opened", conversation, isResumed: asked !== undefined, model };
  }

  async prompt(prompt: AgyPrompt): Promise<AgentAnswer> {
    // A stopped owner may never reach another hook during a long reply. Reopen its conversation
    // for the admitted priority prompt unless the owner still carries other work. endProcess
    // detaches synchronously; runner.current waits for exit before writing to the next owner.
    if (
      prompt.isNow === true &&
      this.pipe.hooks.isStopping &&
      this.pipe.turn.current === undefined &&
      !this.pipe.background.isAnythingLeft()
    ) {
      this.pipe.turn.follow(this.pipe.endProcess());
    }
    const text = prompt.blocks.map((block) => stringField(block, "text") ?? "").join("");
    const raw = await this.pipe.send({ ...prompt, text });
    await this.news.flushed();
    return answerOf(raw);
  }

  async reconcileTranscript(): Promise<void> {
    const read = Promise.withResolvers<void>();
    this.pipe.take(async () => {
      try {
        await this.pipe.readOn();
      } finally {
        read.resolve();
      }
    });
    await read.promise;
    await this.news.flushed();
  }

  stop(): void {
    this.pipe.stop();
  }

  end(): void {
    this.watcher?.stop();
    this.news.end();
  }

  close(): void {
    this.end();
    this.pipe.close();
  }
}

/** What the session has of it, but for what the process's own edges add. */
type AgyLink = Omit<AgyConnection, "lastWords" | "attached"> & { hook(run: AgyHookRun): void };

function linkAgy(edges: AgyConnectionEdges): AgyLink {
  const session = new AgySession(edges);
  const { pipe } = session;
  return {
    open: (opening: AgyOpening): Promise<AgyOpened> => session.open(opening),
    saveAttached: (file: AttachedFile): string => edges.saveAttached(file),
    prompt: (prompt: AgyPrompt): Promise<AgentAnswer> => session.prompt(prompt),
    recallSteer: (uuid: string): boolean => pipe.intake.recall(uuid),
    stop: (): void => session.stop(),
    stopSubagent: (conversation: string): boolean => pipe.handOver.stopSubagent(conversation),
    placeOfSubagent: (conversation: string): SubagentPlace | undefined => pipe.handOver.placeOf(conversation),
    endSubagentProcess: (conversation: string, ended: (task: string) => void): void =>
      pipe.handOver.endWithProcess(conversation, ended),
    act: (text: string): void => pipe.handOver.act(text),
    atIdle: (apply: () => void): void => pipe.turn.atIdle(apply),
    workAtRisk: () => ({
      owner: pipe.runner.program?.id,
      turn: pipe.turn.current,
      tasks: pipe.background.names(),
      calls: [...pipe.output.owners.keys()].flatMap((step) => pipe.output.calls.get(step) ?? []),
      steers: [...pipe.intake.messages],
    }),
    endForChange: (ended: (task: string) => void): void => pipe.handOver.endWithProcess(undefined, ended),
    reopenNative: (now: () => number): Promise<number> => pipe.runner.reopen(now),
    configure: (settings: AgySettings): void => pipe.configure(settings),
    instruct: (brief: string | undefined): void => pipe.intake.instruct(brief),
    allow: (ask: string): void => pipe.decide(ask, { kind: "allow" }),
    refuse: (ask: string, text: string): void => pipe.decide(ask, { kind: "deny", text }),
    reply: (question: string, text: string): void => pipe.decide(question, { kind: "answer", text }),
    markStepDrawn: (stepIndex: number): void => {
      pipe.output.told.set(stepIndex, Number.POSITIVE_INFINITY);
    },
    reconcileTranscript: (): Promise<void> => session.reconcileTranscript(),
    incoming: (): AsyncIterable<AgyNews> => session.news,
    hook: (run: AgyHookRun): void => pipe.hook(run),
    close: (): void => session.close(),
  };
}

export type { AgyConnectionEdges, AgyLink };
export { linkAgy };
