/*
 * A top-level string field of a JSON object read from its text, or from as much of it as has come, without parsing the
 * rest: a user message's `uuid` sits among fields whose values may hold anything, a nested object with a `uuid` of its
 * own or megabytes of a pasted image, and only the message's own field names it. Strings are stepped over whole, so
 * nothing inside one is read as structure.
 */

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const COMMA = 0x2c;
const COLON = 0x3a;
/** Space and the control characters below it, which JSON allows only as whitespace between tokens. */
const SPACE = 0x20;

/** Where the string opened at `open` ends, at its closing quote; -1 when its end has not come. */
function stringEndOf(text: string, open: number): number {
  let at = text.indexOf('"', open + 1);
  while (at !== -1) {
    let slashes = 0;
    while (text.charCodeAt(at - 1 - slashes) === BACKSLASH) {
      slashes += 1;
    }
    if (slashes % 2 === 0) {
      return at;
    }
    at = text.indexOf('"', at + 1);
  }
  return -1;
}

/** The string a JSON string literal spells; undefined when it is no string a JSON reader would take. */
function decodedOf(literal: string): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(literal);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

/** Whether the string literal names the field `name`, however it is spelled: a name may be written with escapes. */
function isNamed(literal: string, name: string): boolean {
  if (literal.length === name.length + 2) {
    return literal.slice(1, -1) === name;
  }
  return literal.includes("\\") && decodedOf(literal) === name;
}

/** Where the reader is in the object's own fields: before a name, after the wanted one, or anywhere else. */
type Place = "name" | "wanted" | "other";

interface Reader {
  depth: number;
  place: Place;
}

/** Steps over one character outside a string, keeping the depth and the place among the object's own fields. */
function stepOver(reader: Reader, code: number): void {
  if (code === OPEN_OBJECT || code === OPEN_ARRAY) {
    reader.depth += 1;
    if (reader.depth === 1) {
      reader.place = "name";
    }
  } else if (code === CLOSE_OBJECT || code === CLOSE_ARRAY) {
    reader.depth -= 1;
  } else if (code === COMMA && reader.depth === 1) {
    reader.place = "name";
  } else if (code !== COLON && reader.depth === 1 && reader.place === "wanted" && code > SPACE) {
    reader.place = "other";
  }
}

/**
 * Steps over the string that opens at `at`: the wanted field's value is read, and a name at the object's own level
 * says whether its value is the wanted one. Returns where reading goes on, or the value once read.
 */
function stepOverString(
  reader: Reader,
  text: string,
  read: { readonly at: number; readonly name: string },
): { readonly next: number } | { readonly value: string | undefined } {
  const end = stringEndOf(text, read.at);
  if (end === -1) {
    return { value: undefined };
  }
  if (reader.depth === 1 && reader.place === "wanted") {
    return { value: decodedOf(text.slice(read.at, end + 1)) };
  }
  if (reader.depth === 1 && reader.place === "name") {
    reader.place = "other";
    if (isNamed(text.slice(read.at, end + 1), read.name)) {
      reader.place = "wanted";
    }
  }
  return { next: end + 1 };
}

/** The value of the object's own string field `name`; undefined when it has none, or it has not come yet. */
function topLevelStringOf(text: string, name: string): string | undefined {
  const reader: Reader = { depth: 0, place: "other" };
  let at = 0;
  while (at < text.length) {
    const code = text.charCodeAt(at);
    at += 1;
    if (code === QUOTE) {
      const stepped = stepOverString(reader, text, { at: at - 1, name });
      if ("value" in stepped) {
        return stepped.value;
      }
      at = stepped.next;
    } else {
      stepOver(reader, code);
    }
  }
  return undefined;
}

/**
 * Whether the object's own field `name` is the literal `true`, read as a JSON reader would: of a name written twice,
 * the last counts. False when it has none, or its value has not come yet.
 */
function topLevelTrueOf(text: string, name: string): boolean {
  const reader: Reader = { depth: 0, place: "other" };
  let isTrue = false;
  let at = 0;
  while (at < text.length) {
    const code = text.charCodeAt(at);
    if (reader.depth === 1 && reader.place === "wanted" && code > SPACE && code !== COLON) {
      isTrue = text.startsWith("true", at);
      reader.place = "other";
    }
    at += 1;
    if (code === QUOTE) {
      const end = stringEndOf(text, at - 1);
      if (end === -1) {
        return isTrue;
      }
      stepOverString(reader, text, { at: at - 1, name });
      at = end + 1;
    } else {
      stepOver(reader, code);
    }
  }
  return isTrue;
}

export { topLevelStringOf, topLevelTrueOf };
