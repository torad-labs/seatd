import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import { isSessionFileName, slugifyWorkDir, withoutTrailingSlash } from "./transcript.policy.ts";
import { joinPath, resolveDirectory, resolveFolder } from "./transcript-files.ts";

/*
 * Path/template helpers for `sessionFiles` transcript layouts: expands `{workDir}`, `{workDirSlug}`, and `{session}`
 * (after `resolveTranscriptLayout` expands `${VAR:-default}` and `~/`, refusing a launch value that holds a placeholder
 * of its own) with zero state/rollout cycles. The three are expanded in one pass, so a workDir whose name holds a
 * placeholder's text is never read as one.
 */

type SessionFilesLayout = Extract<TranscriptLayout, { readonly format: "sessionFiles" }>;

interface SessionFileLookup {
  readonly homeDir: string;
  readonly workDir: string;
  readonly sessionId: string | undefined;
}

const SESSION_SLOT = "{session}";
const WORK_DIR_SLOT = "{workDir}";
const SLUG_SLOT = ["{workDir", "Slug}"].join("");
const REGEX_META = /[.*+?^${}()|[\]\\]/gu;
const SLOT = /\{(?:workDir|workDirSlug|session)\}/gu;

/** The template with each slot `values` names expanded, in one pass; a slot it does not name stays as written. */
function expandSlots(template: string, values: ReadonlyMap<string, string>): string {
  return template.replace(SLOT, (slot) => values.get(slot) ?? slot);
}

/** The seat's workDir as the harness runs in it, and its slug (`slugifyWorkDir`), by the slots that name them. */
function workDirSlotsOf(workDir: string): Map<string, string> {
  const resolvedWorkDir = withoutTrailingSlash(resolveDirectory(workDir));
  return new Map([
    [WORK_DIR_SLOT, resolvedWorkDir],
    [SLUG_SLOT, slugifyWorkDir(resolvedWorkDir)],
  ]);
}

function absoluteIn(homeDir: string, expanded: string): string {
  if (expanded.startsWith("/")) {
    return expanded;
  }
  return joinPath(homeDir, expanded);
}

function expandedBaseOf(
  layout: SessionFilesLayout,
  lookup: { readonly homeDir: string; readonly workDir: string },
): string {
  return absoluteIn(lookup.homeDir, expandSlots(layout.path, workDirSlotsOf(lookup.workDir)));
}

function findSessionFile(layout: SessionFilesLayout, lookup: SessionFileLookup): string | undefined {
  if (lookup.sessionId === undefined || !isSessionFileName(lookup.sessionId)) {
    return undefined;
  }
  const slots = workDirSlotsOf(lookup.workDir).set(SESSION_SLOT, lookup.sessionId);
  return absoluteIn(lookup.homeDir, expandSlots(layout.path, slots));
}

function extractSlotId(filePath: string, pattern: string): string | undefined {
  const parts = pattern.split(SESSION_SLOT);
  const placeholders = parts.length - 1;
  if (placeholders <= 0) {
    return undefined;
  }
  const idLength = (filePath.length - parts.join("").length) / placeholders;
  if (!Number.isInteger(idLength) || idLength <= 0) {
    return undefined;
  }
  const start = parts[0]?.length ?? 0;
  const candidate = filePath.slice(start, start + idLength);
  if (!isSessionFileName(candidate) || pattern.replaceAll(SESSION_SLOT, candidate) !== filePath) {
    return undefined;
  }
  return candidate;
}

function sessionIdOfSessionFile(
  layout: SessionFilesLayout,
  options: { readonly homeDir: string; readonly workDir: string; readonly filePath: string },
): string | undefined {
  const base = expandedBaseOf(layout, options);
  const direct = extractSlotId(options.filePath, base);
  if (direct !== undefined) {
    return direct;
  }
  const slash = base.indexOf(SESSION_SLOT);
  if (slash <= 0) {
    return undefined;
  }
  const dirEnd = base.lastIndexOf("/", slash);
  if (dirEnd <= 0) {
    return undefined;
  }
  const resolvedPrefix = resolveFolder(base.slice(0, dirEnd));
  const resolvedActual = resolveFolder(options.filePath);
  return extractSlotId(resolvedActual, `${resolvedPrefix}${base.slice(dirEnd)}`);
}

/** A regex for every file a template can name: any workDir, any slug and any session in their slots. */
function candidatePatternOf(base: string): RegExp {
  const patternSource = base
    .split(WORK_DIR_SLOT)
    .map((chunk) =>
      chunk
        .split(SLUG_SLOT)
        .map((piece) =>
          piece
            .split(SESSION_SLOT)
            .map((literal) => literal.replace(REGEX_META, "\\$&"))
            .join("[A-Za-z0-9][A-Za-z0-9._-]*"),
        )
        .join("[^/]+"),
    )
    .join("/.+");
  return new RegExp(`^${patternSource}$`, "u");
}

/**
 * The template with the folders before its first slot named as the kernel names them, every symlink followed: a
 * descriptor's path is always the file's real one, as /tmp's under macOS's /private.
 */
function resolvedBaseOf(base: string): string {
  const slot = base.indexOf("{");
  const cut = base.lastIndexOf("/", slot);
  if (slot <= 0 || cut <= 0) {
    return base;
  }
  return `${resolveFolder(base.slice(0, cut))}${base.slice(cut)}`;
}

function isSessionFilesCandidate(layout: SessionFilesLayout, homeDir: string, filePath: string): boolean {
  if (!filePath.endsWith(".jsonl")) {
    return false;
  }
  let base = layout.path;
  if (!(base.startsWith("/") || base.startsWith(WORK_DIR_SLOT))) {
    base = joinPath(homeDir, base);
  }
  return [base, resolvedBaseOf(base)].some((template) => candidatePatternOf(template).test(filePath));
}

export type { SessionFilesLayout };
export { findSessionFile, isSessionFilesCandidate, sessionIdOfSessionFile };
