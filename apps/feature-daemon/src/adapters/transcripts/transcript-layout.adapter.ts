import {
  isRecordedStart,
  type ProcessStart,
  parseProcessStart,
  type StartForm,
} from "@seatd/host/process-start";
import { readBoundedJsonRecord } from "#adapters/host-files/bounded-record.ts";
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import { type LayoutContext, pathTemplateKeys, templatePathOf } from "./path-template.policy.ts";
import type {
  ObservedProcess,
  OwnedHarnessEvidence,
  ProcessObserver,
  ProcessOwner,
  ProcessWriters,
} from "./process-observation.types.ts";
import { isStampedStart, isStreamJsonRecord, namedFiles } from "./process-reads.policy.ts";
import { sessionRootsOf, sessionsRootOf } from "./rollout-days.ts";
import { isSessionFilesCandidate } from "./session-files-layout.adapter.ts";
import { isExpectedFsError, resolveFolder } from "./transcript-files.ts";

const DAY_ROLLOUT = /\/\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/u;
const MAX_PROCESS_RECORD_BYTES = 32_768;

interface ResolvedTranscriptLayout {
  readonly layout: TranscriptLayout;
  /** Verifies the process identity and selected path-template values, which were read once, before they are used. */
  isCurrent(): boolean;
}

/**
 * Resolve profile path templates against one seat's launch environment, never the daemon's env. A layout any of whose
 * paths is refused (`templatePathOf`) is no layout: the seat's transcript is not looked for.
 */
function resolveTranscriptLayout(
  layout: TranscriptLayout | undefined,
  context: LayoutContext,
): TranscriptLayout | undefined {
  if (layout === undefined) {
    return undefined;
  }
  const pathOf = (template: string): string | undefined => templatePathOf(template, context);
  if (layout.format === "processRecords") {
    const recordsDir = pathOf(layout.recordsDir);
    const projectsDir = pathOf(layout.projectsDir);
    if (recordsDir === undefined || projectsDir === undefined) {
      return undefined;
    }
    return { ...layout, recordsDir, projectsDir };
  }
  if (layout.format === "sessionFiles") {
    const path = pathOf(layout.path);
    if (path === undefined) {
      return undefined;
    }
    return { format: "sessionFiles", path };
  }
  const roots = layout.roots.map(pathOf);
  if (roots.some((root) => root === undefined)) {
    return undefined;
  }
  return { format: "dayFolders", roots: roots.filter((root): root is string => root !== undefined) };
}

function isWithin(path: string, root: string): boolean {
  const resolvedPath = resolveFolder(path);
  const resolvedRoot = resolveFolder(root);
  return resolvedPath.startsWith(`${resolvedRoot}/`);
}

function isProfileTranscript(layout: TranscriptLayout, homeDir: string, path: string): boolean {
  if (layout.format === "processRecords") {
    return path.endsWith(".jsonl") && isWithin(path, layout.projectsDir);
  }
  if (layout.format === "sessionFiles") {
    return isSessionFilesCandidate(layout, homeDir, path);
  }
  if (!DAY_ROLLOUT.test(path)) {
    return false;
  }
  const root = resolveFolder(sessionsRootOf(path));
  return sessionRootsOf(homeDir, layout).some((candidate) => root === resolveFolder(candidate));
}

/**
 * Whether a record names its process's start: in the field and a form its profile names, or, for a stream-json record
 * that writes no start (`isStreamJsonRecord`), by the wall-clock ms it stamped as it began (`isStampedStart`).
 */
function isStartOfRecord(
  record: Readonly<Record<string, unknown>>,
  seen: {
    readonly layout: Extract<TranscriptLayout, { readonly format: "processRecords" }>;
    readonly field: string;
    readonly candidate: ObservedProcess;
    readonly observer: ProcessObserver;
  },
): boolean {
  const { layout, field, candidate, observer } = seen;
  const startAs = (written: string, form: StartForm): string | undefined => observer.startAs(written, form);
  if (record[field] === undefined && isStreamJsonRecord(record)) {
    return isStampedStart(record.startedAt, { identity: candidate.identity, startAs });
  }
  const start = parseProcessStart(candidate.identity);
  return (
    start !== undefined &&
    isRecordedStart(record[field], {
      start,
      forms: layout.procStartForms,
      startAs: (written: ProcessStart, form: StartForm): string | undefined => startAs(written, form),
    })
  );
}

/**
 * A process-record profile can retain native identity after the harness closes its transcript descriptor. The record
 * names its process by its start, in a form the profile says the harness writes it in.
 */
function hasCurrentProcessRecord(
  layout: TranscriptLayout,
  seen: { readonly candidate: ObservedProcess; readonly observer: ProcessObserver },
): boolean {
  const { candidate, observer } = seen;
  if (
    layout.format !== "processRecords" ||
    layout.pidField === undefined ||
    layout.procStartField === undefined
  ) {
    return false;
  }
  const raw = readBoundedJsonRecord(`${layout.recordsDir}/${candidate.pid}.json`, MAX_PROCESS_RECORD_BYTES, {
    isExpectedFsError,
  });
  return (
    raw !== undefined &&
    raw[layout.pidField] === candidate.pid &&
    isStartOfRecord(raw, { layout, field: layout.procStartField, candidate, observer })
  );
}

/** A child can replace a direct launch only by its profile's live transcript or process-record evidence. */
function ownedHarnessEvidence(
  layout: TranscriptLayout,
  context: Required<Pick<LayoutContext, "homeDir">> & {
    readonly observer: ProcessObserver;
    readonly owner: ProcessOwner;
  },
): OwnedHarnessEvidence {
  let cachedWriters: ProcessWriters | undefined;
  const writersOf = (): ProcessWriters => {
    cachedWriters ??= context.observer.writers(context.owner, { isFresh: true });
    return cachedWriters;
  };
  const writesTranscript = (process: ObservedProcess, candidate: TranscriptLayout): boolean => {
    const writers = writersOf();
    return (
      writers.kind === "complete" &&
      namedFiles(writers.files).some(
        (file) =>
          file.pids?.includes(process.pid) === true &&
          isProfileTranscript(candidate, context.homeDir, file.path),
      )
    );
  };
  return {
    isFoundThroughEnvironment: layout.format === "processRecords",
    isInconclusive: (): boolean => cachedWriters?.kind === "unknown",
    isCandidate: (process: ObservedProcess): boolean => {
      if (layout.format === "processRecords") {
        return true;
      }
      const writers = writersOf();
      return (
        writers.kind === "complete" && writers.files.some((file) => file.pids?.includes(process.pid) === true)
      );
    },
    matches: (process: ObservedProcess, values: ReadonlyMap<string, string | undefined>): boolean => {
      const candidate = resolveTranscriptLayout(layout, { ...context, ownedValues: values });
      return (
        candidate !== undefined &&
        (hasCurrentProcessRecord(candidate, { candidate: process, observer: context.observer }) ||
          writesTranscript(process, candidate))
      );
    },
  };
}

/**
 * A running harness may replace path roots after its wrapper's launch only from unique profile transcript
 * evidence. Direct launches keep their recorded root despite ordinary tool children.
 */
function resolveOwnedTranscriptLayout(
  layout: TranscriptLayout | undefined,
  context: LayoutContext & {
    readonly observer?: ProcessObserver | undefined;
    readonly owner?: ProcessOwner | undefined;
  },
): ResolvedTranscriptLayout | undefined {
  if (layout === undefined) {
    return undefined;
  }
  const keys = pathTemplateKeys(layout);
  const { observer, owner } = context;
  if (keys.length === 0 || owner === undefined || observer?.resolveOwnedEnvironment === undefined) {
    const resolved = resolveTranscriptLayout(layout, context);
    if (resolved === undefined) {
      return undefined;
    }
    return { layout: resolved, isCurrent: (): boolean => true };
  }
  const environment = observer.resolveOwnedEnvironment(owner, {
    requested: keys,
    evidence: () => ownedHarnessEvidence(layout, { homeDir: context.homeDir, observer, owner }),
  });
  if (environment.kind === "unavailable") {
    return undefined;
  }
  const resolved = resolveTranscriptLayout(layout, { ...context, ownedValues: environment.values });
  if (resolved === undefined) {
    return undefined;
  }
  return { layout: resolved, isCurrent: environment.isCurrent };
}

export type { ResolvedTranscriptLayout };
export { resolveOwnedTranscriptLayout, resolveTranscriptLayout };
