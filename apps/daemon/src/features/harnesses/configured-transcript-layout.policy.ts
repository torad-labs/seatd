import { type Fields, isFields, optional, readFields, readText } from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import { readStartForms } from "./configured-profile-fields.policy.ts";
import type { TranscriptLayout } from "./harness.types.ts";
import { DAY_FOLDERS_KEYS, PROCESS_RECORDS_KEYS, SESSION_FILES_KEYS } from "./profile-keys.policy.ts";
import { SESSION_PLACEHOLDER } from "./session-flags.policy.ts";

/** The `dayFolders` root segment that stands for every folder there. */
const EVERY_FOLDER = "*";

/**
 * Whether a path template has a segment that could leave the folders it names, `.` or `..`, or an empty one, as
 * written; one a launch value brings is refused when the template is expanded (transcript-layout.adapter.ts). A
 * leading `/` is an absolute template's root, not an empty segment.
 */
function hasStraySegment(template: string): boolean {
  const segments = template.split("/");
  if (template.startsWith("/")) {
    segments.shift();
  }
  return segments.some((segment) => segment === "" || segment === "." || segment === "..");
}

/**
 * A folder as a path template names it (`${VAR:-fallback}`, `~/`, absolute, or relative to the home folder) that never
 * leaves it: no empty, `.` or `..` segment. A `*` stands for every folder there, as a whole segment and only where
 * allowed.
 */
function readHomeFolder(
  raw: unknown,
  options: { readonly at: string; readonly isEveryFolderAllowed: boolean },
): Result<string, string> {
  const folder = readText(raw, options.at);
  if (!folder.ok) {
    return folder;
  }
  if (hasStraySegment(folder.value)) {
    return err(`${options.at} must not hold an empty, '.' or '..' segment`);
  }
  const segments = folder.value.split("/");
  const isWildcardKept = segments.every(
    (segment) =>
      !segment.includes(EVERY_FOLDER) || (options.isEveryFolderAllowed && segment === EVERY_FOLDER),
  );
  if (isWildcardKept) {
    return folder;
  }
  return err(`${options.at} may hold ${EVERY_FOLDER} only as a whole segment of a dayFolders root`);
}

function readProcessRecords(raw: Fields): Result<TranscriptLayout, string> {
  const fields = readFields(raw, { at: "transcripts", keys: PROCESS_RECORDS_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const recordsDir = readHomeFolder(fields.value.recordsDir, {
    at: "transcripts.recordsDir",
    isEveryFolderAllowed: false,
  });
  if (!recordsDir.ok) {
    return recordsDir;
  }
  const projectsDir = readHomeFolder(fields.value.projectsDir, {
    at: "transcripts.projectsDir",
    isEveryFolderAllowed: false,
  });
  if (!projectsDir.ok) {
    return projectsDir;
  }
  const pidField = optional(fields.value.pidField, (present) => readText(present, "transcripts.pidField"));
  if (!pidField.ok) {
    return pidField;
  }
  const procStartField = optional(fields.value.procStartField, (present) =>
    readText(present, "transcripts.procStartField"),
  );
  if (!procStartField.ok) {
    return procStartField;
  }
  const procStartForms = optional(fields.value.procStartForms, (present) =>
    readStartForms(present, "transcripts.procStartForms"),
  );
  if (!procStartForms.ok) {
    return procStartForms;
  }
  const identityFields = {
    ...(pidField.value !== undefined && { pidField: pidField.value }),
    ...(procStartField.value !== undefined && { procStartField: procStartField.value }),
    ...(procStartForms.value !== undefined && { procStartForms: procStartForms.value }),
  };
  return ok({
    format: "processRecords",
    recordsDir: recordsDir.value,
    projectsDir: projectsDir.value,
    ...identityFields,
  });
}

function readDayFolders(raw: Fields): Result<TranscriptLayout, string> {
  const fields = readFields(raw, { at: "transcripts", keys: DAY_FOLDERS_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const listed = fields.value.roots;
  if (!Array.isArray(listed) || listed.length === 0) {
    return err("transcripts.roots must be a non-empty list of folders");
  }
  const roots: string[] = [];
  for (const [index, root] of listed.entries()) {
    const folder = readHomeFolder(root, { at: `transcripts.roots[${index}]`, isEveryFolderAllowed: true });
    if (!folder.ok) {
      return folder;
    }
    roots.push(folder.value);
  }
  return ok({ format: "dayFolders", roots });
}

function readSessionFiles(raw: Fields): Result<TranscriptLayout, string> {
  const fields = readFields(raw, { at: "transcripts", keys: SESSION_FILES_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const path = readText(fields.value.path, "transcripts.path");
  if (!path.ok) {
    return path;
  }
  if (hasStraySegment(path.value) || path.value.includes(EVERY_FOLDER)) {
    return err("transcripts.path must not hold an empty, '.' or '..' segment, or '*'");
  }
  if (!(path.value.includes(SESSION_PLACEHOLDER) && path.value.endsWith(".jsonl"))) {
    return err(`transcripts.path must end with '.jsonl' and hold ${SESSION_PLACEHOLDER}`);
  }
  return ok({ format: "sessionFiles", path: path.value });
}

export function readTranscripts(raw: unknown): Result<TranscriptLayout, string> {
  if (!isFields(raw)) {
    return err("transcripts must be an object");
  }
  if (raw.format === "processRecords") {
    return readProcessRecords(raw);
  }
  if (raw.format === "dayFolders") {
    return readDayFolders(raw);
  }
  if (raw.format === "sessionFiles") {
    return readSessionFiles(raw);
  }
  return err("transcripts.format must be 'processRecords', 'dayFolders' or 'sessionFiles'");
}
