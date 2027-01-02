import { choiceQuestion, commandAsk } from "./_acp-agent-surface-rows.ts";
import type { AgentReply, FakeAgy } from "./_acp-fake-connection.ts";
import type { AgentAskKind, Trace, TraceEvent } from "./_acp-model-trace.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * What `agy` asks: leave to run a call, or the person's answer to a question. It waits on each from the moment it asks,
 * and names each by its call's id, which no other call has. One the translator has not read yet waits among `agy`'s
 * news, and what `agy` asks after it queues behind it. What is still unread is read before the session closes the
 * launch, or Desktop its input. (Updates are read as they are said and do not wait behind it.) `agy` may stop waiting
 * on an ask no one answered: it is then over, and an answer to it reaches nothing.
 */

/** Something `agy` asked that no answer has ended yet. */
interface Outstanding {
  readonly launch: number;
  readonly id: string;
  readonly ask: AgentAskKind;
}

/** Notes `event` in `open`, the asks still outstanding, oldest first. */
function noteRequest(open: Outstanding[], event: TraceEvent): void {
  if (event.kind === "ask") {
    open.push({ launch: event.launch, id: event.id, ask: event.ask });
  } else if (event.kind === "reply" || event.kind === "withdrawn") {
    const at = open.findIndex((ask) => ask.launch === event.launch && ask.id === event.id);
    if (at >= 0) {
      open.splice(at, 1);
    }
  }
}

/** The asks outstanding after `trace`, oldest first. */
function outstandingAfter(trace: Trace): readonly Outstanding[] {
  const open: Outstanding[] = [];
  for (const event of trace) {
    noteRequest(open, event);
  }
  return open;
}

/** The ids of what launch `launch` asked that is not over yet, oldest first. */
function unansweredAsks(trace: Trace, launch: number): readonly string[] {
  return outstandingAfter(trace)
    .filter((ask) => ask.launch === launch)
    .map((ask) => ask.id);
}

/** A launch's side of what it asks: how it tells the translator, and what the translator has not read yet. */
interface Asking {
  readonly index: number;
  readonly agent: Pick<FakeAgy, "emit">;
  readonly unread: AgyNews[];
}

/** Told now, or queued behind what the translator has not read. */
function tell(launch: Pick<Asking, "agent" | "unread">, news: AgyNews): void {
  if (launch.unread.length > 0) {
    launch.unread.push(news);
  } else {
    launch.agent.emit(news);
  }
}

/** `agy` asks, left unread when `isUnread`. */
function askPerson(
  trace: TraceEvent[],
  launch: Asking,
  asked: { readonly id: string; readonly ask: AgentAskKind; readonly isUnread?: boolean | undefined },
): void {
  const { id, ask } = asked;
  trace.push({ kind: "ask", launch: launch.index, id, ask });
  let news = commandAsk(id);
  if (ask === "question") {
    news = choiceQuestion(id);
  }
  if (asked.isUnread === true) {
    launch.unread.push(news);
  } else {
    tell(launch, news);
  }
}

/** `agy` waits no more on something it asked, `pick` choosing which; the translator reads so after the ask itself. */
function withdrawAsk(trace: TraceEvent[], launch: Asking, pick: number): void {
  const open = unansweredAsks(trace, launch.index);
  const id = open[pick % Math.max(1, open.length)];
  if (id !== undefined) {
    trace.push({ kind: "withdrawn", launch: launch.index, id });
    tell(launch, { kind: "withdrawn", id });
  }
}

/** The translator reads what `agy` told it and it has not read yet. */
function readUnread(launch: Pick<Asking, "agent" | "unread">): void {
  for (const news of launch.unread.splice(0)) {
    launch.agent.emit(news);
  }
}

/**
 * The translator reads, as it closes the connection, what it had not read: the ids of the asks among it, which no
 * answer reaches.
 */
function readUnreadAtClose(launch: Pick<Asking, "agent" | "unread">): readonly string[] {
  const asks = launch.unread.flatMap((news) => {
    if (news.kind === "ask" || news.kind === "question") {
      return [news.id];
    }
    return [];
  });
  readUnread(launch);
  return asks;
}

/** Notes the translator's answer on `launch`; on a closed connection it reaches nothing, and is none. */
function noteReply(
  trace: TraceEvent[],
  launch: { readonly index: number; readonly isClosed: boolean },
  reply: Pick<AgentReply, "id" | "decision">,
): void {
  if (!launch.isClosed) {
    trace.push({ kind: "reply", launch: launch.index, ...reply });
  }
}

export type { Outstanding };
export { askPerson, noteReply, noteRequest, outstandingAfter, readUnread, readUnreadAtClose, withdrawAsk };
