type Result<Value, Failure> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly error: Failure };

function ok<Value>(value: Value): { readonly ok: true; readonly value: Value } {
  return { ok: true, value };
}

function err<Failure>(error: Failure): { readonly ok: false; readonly error: Failure } {
  return { ok: false, error };
}

/** A provider or executable name: a plain file name, so it is never a path or a flag. */
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/** The last C0 control character, DEL, and the last C1 control character: the codes a text must not carry. */
const LAST_C0_CONTROL_CODE = 0x1f;
const DEL_CODE = 0x7f;
const LAST_C1_CONTROL_CODE = 0x9f;

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= LAST_C0_CONTROL_CODE || (code >= DEL_CODE && code <= LAST_C1_CONTROL_CODE)) {
      return true;
    }
  }
  return false;
}

function readTextList(raw: unknown, at: string): Result<readonly string[], string> {
  if (!Array.isArray(raw)) {
    return err(`${at} must be a list of strings`);
  }
  const texts: string[] = [];
  for (const [index, entry] of raw.entries()) {
    const text = readText(entry, `${at}[${index}]`);
    if (!text.ok) {
      return text;
    }
    texts.push(text.value);
  }
  return ok(texts);
}

type Fields = Readonly<Record<string, unknown>>;

function isFields(raw: unknown): raw is Fields {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

/** `patch` laid over `base` as a profiles file overrides a profile: objects merge, anything else replaces. */
function mergeFields<Merged extends Fields>(base: Merged, patch: Merged): Merged;
function mergeFields(base: Fields, patch: Fields): Fields {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (key !== "__proto__" && key !== "constructor" && key !== "prototype") {
      const before = merged[key];
      merged[key] = value;
      if (isFields(value) && isFields(before)) {
        merged[key] = mergeFields(before, value);
      }
    }
  }
  return merged;
}

/** Known fields only; the profile reader reports unknown keys as warnings. */
function readFields(
  raw: unknown,
  options: { readonly at: string; readonly keys: readonly string[] },
): Result<Fields, string> {
  if (!isFields(raw)) {
    return err(`${options.at} must be an object`);
  }
  return ok(Object.fromEntries(Object.entries(raw).filter(([key]) => options.keys.includes(key))));
}

function readText(raw: unknown, at: string): Result<string, string> {
  if (typeof raw !== "string" || raw.length === 0 || hasControlCharacter(raw)) {
    return err(`${at} must be a non-empty string with no control characters`);
  }
  return ok(raw);
}

function readName(raw: unknown, at: string): Result<string, string> {
  if (typeof raw !== "string" || !PLAIN_NAME.test(raw)) {
    return err(
      `${at} must be a plain name of at most 64 characters: letters, digits, '.', '_' and '-', starting with a letter or digit`,
    );
  }
  return ok(raw);
}

/** Distinct executable basenames; paths and flag-like names cannot become UI aliases. */
function readNameList(raw: unknown, at: string): Result<readonly string[], string> {
  if (!Array.isArray(raw)) {
    return err(`${at} must be a list of plain names`);
  }
  const names: string[] = [];
  for (const entry of raw) {
    const name = readName(entry, at);
    if (!name.ok) {
      return name;
    }
    if (names.includes(name.value)) {
      return err(`${at} repeats '${name.value}'`);
    }
    names.push(name.value);
  }
  return ok(names);
}

/** An optional field read by `read`, undefined when absent. */
function optional<T>(
  raw: unknown,
  read: (present: unknown) => Result<T, string>,
): Result<T | undefined, string> {
  if (raw === undefined || raw === null) {
    return ok(undefined);
  }
  return read(raw);
}

export type { Fields, Result };
export {
  err,
  isFields,
  mergeFields,
  ok,
  optional,
  readFields,
  readName,
  readNameList,
  readText,
  readTextList,
};
