import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { ROOT_VARIABLE } from "@seatd/protocol/root-folder";

type Variables = Readonly<Record<string, string>>;
const ROOTS: ReadonlySet<string> = new Set([
  ROOT_VARIABLE.current,
  ...ROOT_VARIABLE.former,
  "HOME",
  "XDG_STATE_HOME",
]);
const FILE_ENTRY = /^(?<path>\/.+) \(ignore_errors=(?<optional>yes|no)\)$/u;
const SPECIAL_PATH = /[*?[]/u;
// A quoted value can span lines. Consume other assignments too, so their contents are never treated as roots.
const ASSIGNMENT =
  /^[ \t]*(?<name>[a-zA-Z_]\w*)[ \t]*=[ \t]*(?:'(?<single>[^']*)'|"(?<double>(?:[^"\\]|\\.)*)"|(?<bare>(?:[^\\\r\n]|\\.)*))/gmsu;
const CONTINUATION = /\\\r?\n/gu;
const QUOTED_ESCAPE = /\\(?<escaped>["\x60$\\])/gu;
const BARE_ESCAPE = /\\(?<escaped>.)/gu;

function rootValue(pair: Readonly<Record<string, string | undefined>>): string {
  if (pair.single !== undefined) {
    return pair.single;
  }
  if (pair.double !== undefined) {
    return pair.double.replaceAll(CONTINUATION, "").replaceAll(QUOTED_ESCAPE, "$<escaped>");
  }
  return (pair.bare ?? "").trimEnd().replaceAll(CONTINUATION, "").replaceAll(BARE_ESCAPE, "$<escaped>");
}

/** Read only root assignments. No expansion, substitution or execution of file contents. */
function fileVariables(text: string): Variables {
  const variables: Record<string, string> = {};
  for (const match of text.matchAll(ASSIGNMENT)) {
    const pair = match.groups;
    if (pair?.name !== undefined && ROOTS.has(pair.name)) {
      variables[pair.name] = rootValue(pair);
    }
  }
  return variables;
}

/** The manager has resolved drop-ins and specifiers, but opens each file only when starting the unit. */
async function readEntry(line: string): Promise<Result<Variables, string>> {
  const entry = FILE_ENTRY.exec(line)?.groups;
  const path = entry?.path;
  if (path === undefined || SPECIAL_PATH.test(path)) {
    return err("the unit's EnvironmentFiles list cannot be resolved");
  }
  try {
    const file = Bun.file(path);
    if (!(await file.stat()).isFile()) {
      return err("a unit EnvironmentFile is not a regular file");
    }
    return ok(fileVariables(await file.text()));
  } catch (error: unknown) {
    if (entry?.optional === "yes" && error instanceof Error && "code" in error && error.code === "ENOENT") {
      return ok({});
    }
    return err("a unit EnvironmentFile could not be read");
  }
}

async function environmentFiles(list: string): Promise<Result<readonly Variables[], string>> {
  if (list === "") {
    return ok([]);
  }
  const files = await Promise.all(list.split("\n").map(readEntry));
  const variables: Variables[] = [];
  for (const file of files) {
    if (!file.ok) {
      return file;
    }
    variables.push(file.value);
  }
  return ok(variables);
}

export { environmentFiles, ROOTS };
