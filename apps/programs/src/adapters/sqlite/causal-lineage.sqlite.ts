import { type ParentRunHop, parentRunHopOf } from "./tap-sinks.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type Database = WorkflowStore["db"];

interface Decision {
  id: string;
  actor: string;
  role: string;
  checkpoint: string;
  mode?: string | undefined;
}

interface Origin extends Decision {
  operation: string;
  learning: number | null;
}

interface LineageFrame {
  readonly run: string;
  readonly beforeSeq: number;
  readonly trigger?: string | undefined;
}

function originFor(db: Database, run: string, operation: string): Origin | null {
  return db
    .query<Origin, [string, string]>(
      `SELECT o.*,p.mode,p.learning FROM reaction_origins o
       LEFT JOIN reaction_origin_policies p USING(run,operation)
       WHERE o.run=? AND o.operation=?`,
    )
    .get(run, operation);
}

function operationCommitSeq(db: Database, run: string, operation: string): number | undefined {
  const row = db
    .query<{ seq: number }, [string, string]>(
      `SELECT seq FROM reaction_entries
       WHERE run=? AND json_extract(entry,'$.cut.request.operation')=?
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(run, operation);
  return row?.seq;
}

function hasReactionRun(db: Database, run: string): boolean {
  return db.query("SELECT 1 FROM reaction_runs WHERE run=?").get(run) !== null;
}

function beforeSeqForHop(db: Database, parentRun: string, hop: ParentRunHop): number {
  if (hop.revision !== undefined) {
    return hop.revision + 1;
  }
  if (hop.trigger !== undefined) {
    const triggerSeq = operationCommitSeq(db, parentRun, hop.trigger);
    if (triggerSeq !== undefined) {
      return triggerSeq + 1;
    }
  }
  return Number.MAX_SAFE_INTEGER;
}

function lineageFrames(db: Database, run: string, seq: number): readonly LineageFrame[] {
  const frames: LineageFrame[] = [{ run, beforeSeq: seq }];
  const visited = new Set<string>([run]);
  let current: string | undefined = run;
  while (current !== undefined) {
    const hop = parentRunHopOf(db, current);
    if (hop === undefined || visited.has(hop.parent)) {
      break;
    }
    visited.add(hop.parent);
    if (hasReactionRun(db, hop.parent)) {
      frames.push({
        run: hop.parent,
        beforeSeq: beforeSeqForHop(db, hop.parent, hop),
        ...(hop.trigger !== undefined && { trigger: hop.trigger }),
      });
    }
    current = hop.parent;
  }
  return frames;
}

// A menu that selected the attachment itself has no application receipt
// until the child returns. Its pinned trigger is already an immutable edge.
function delegatedOrigin(db: Database, frames: readonly LineageFrame[]): Origin | null {
  for (const frame of frames) {
    if (frame.trigger !== undefined) {
      const origin = originFor(db, frame.run, frame.trigger);
      if (origin) {
        return origin;
      }
    }
  }
  return null;
}

function references(
  payload: string,
  context: { readonly subject: string; readonly contributor: unknown; readonly direct: Origin | null },
): Set<string> | undefined {
  const { subject, contributor, direct } = context;
  const body: { arguments?: Record<string, unknown> } = JSON.parse(payload);
  if (!direct && body.arguments?.subject !== subject) {
    return;
  }
  const refs = new Set<string>();
  if (!direct) {
    refs.add(subject);
  }
  if (contributor !== undefined) {
    if (typeof contributor !== "string" || body.arguments?.contributor !== contributor) {
      return;
    }
    if (contributor !== subject) {
      refs.add(contributor);
    }
  }
  return refs;
}

export type { Decision, Origin };
export { delegatedOrigin, lineageFrames, originFor, references };
