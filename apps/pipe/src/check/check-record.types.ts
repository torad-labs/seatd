import type { QuestionId, Verdict } from "./check-result.types.ts";

/*
 * What is kept of each check run under the seatd root, one JSON line per run in `agent-checks/<harness>.jsonl`:
 * which agent and which seatd build were checked, when, what started the run, which questions it was asked for when
 * not every one, and how each question went. A build and an agent install are told apart by their files as well as
 * their versions, since a version can name more than one build from source, and an agent replaces itself on disk when
 * it updates.
 */

/** A file as it was when the check looked: the same install keeps all of it, a replaced one changes some. */
interface FileMark {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly inode: number;
  readonly device: number;
}

/** The seatd build that ran the check: its version, the commit it was built from, and its file when compiled. */
interface BuildMark {
  readonly version: string;
  readonly commit: string | undefined;
  /** Undefined when it ran from source, which no install is. */
  readonly file: FileMark | undefined;
}

interface AgentMark {
  readonly name: string;
  /** What the agent answered `--version` with. */
  readonly version: string | undefined;
  readonly file: FileMark | undefined;
}

/** What started a run: a person or a script, an install, or a session that found the agent changed. */
type CheckTrigger = "command" | "install" | "agentChange";

/** How a run went: every question passed, one failed, one could not be asked, or the agent could not be run. */
type CheckOutcome = "passed" | "failed" | "unanswered" | "notRun";

/**
 * The agent conversation a run created, which stays in the agent's own history unless the agent's own delete
 * removed it: its id, so a person can find it and remove it with the agent.
 */
interface ConversationMark {
  /** Undefined when the run ended before the agent named a conversation it may have opened. */
  readonly id: string | undefined;
  /** Whether the agent's own delete command removed it when the run ended; a kept run keeps it. */
  readonly isRemoved: boolean;
  /** Why it is still in the agent's history, when it is. */
  readonly reason: string | undefined;
}

interface CheckRecord {
  readonly harness: string;
  readonly agent: AgentMark;
  readonly build: BuildMark;
  readonly checkedAt: string;
  readonly trigger: CheckTrigger;
  readonly outcome: CheckOutcome;
  /** Why the agent could not be run, for a run that never asked. */
  readonly reason: string | undefined;
  readonly questions: readonly { readonly id: QuestionId; readonly verdict: Verdict }[];
  /**
   * The questions the run was asked for by name (`--only`), and no other; undefined for a run of every question. A
   * run of only some is partial: whatever its outcome, it is never the build's check.
   */
  readonly only: readonly QuestionId[] | undefined;
  /** The conversation the run created in the agent's history; undefined when it opened none. */
  readonly conversation: ConversationMark | undefined;
}

export type { AgentMark, BuildMark, CheckOutcome, CheckRecord, CheckTrigger, ConversationMark, FileMark };
