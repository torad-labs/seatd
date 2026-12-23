import { expect, test } from "bun:test";
import { accepts, refusal } from "./_verb-argument-rows.ts";
import { VERB_TABLE } from "./verbs.ts";

const target = "builder-a";

test("write never decodes bytes; only supported encodings select a non-default decoder", () => {
  const write = VERB_TABLE.write.parseArguments;
  const seat = target;
  for (const bytes of ["", "ls\r", "\u001bø", "AP8bfw=="]) {
    const plain = accepts({ seat, bytes, encoding: undefined });
    expect<unknown>(write({ seat, bytes })).toEqual(plain);
    expect<unknown>(write({ seat, bytes, enc: 7 })).toEqual(plain);
    for (const encoding of ["latin1", "base64"]) {
      expect<unknown>(write({ seat, bytes, enc: encoding })).toEqual(accepts({ seat, bytes, encoding }));
    }
  }
  expect<unknown>(write({ seat, bytes: "ls", enc: "rot13" })).toEqual(
    refusal("unsupported write encoding: rot13"),
  );
});

test("seat input cannot dispatch without its string payload", () => {
  const fields = { write: "bytes", submit: "text", signal: "sig", sendMessage: "text" } as const;
  for (const verb of ["write", "submit", "signal", "sendMessage"] as const) {
    const key = fields[verb];
    const spec = VERB_TABLE[verb];
    const missing = refusal(`missing ${key}`);
    expect<unknown>(spec.parseArguments({ seat: target }), verb).toEqual(missing);
    expect<unknown>(spec.parseArguments({ seat: target, [key]: 7 }), verb).toEqual(missing);
  }
});

test("only a text hash makes a screen read conditional", () => {
  const read = VERB_TABLE.readScreen.parseArguments;
  expect<unknown>(read({ seat: target, sinceHash: "abc" })).toEqual(
    accepts({ seat: target, sinceHash: "abc" }),
  );
  expect<unknown>(read({ seat: target, sinceHash: 7 })).toEqual(
    accepts({ seat: target, sinceHash: undefined }),
  );
});

test("only true selects viewport resize; neither mode coerces axes or invents a missing partner", () => {
  const seat = "builder-a";
  const read = VERB_TABLE.resize.parseArguments;
  for (const args of [
    { cols: 80, rows: 24 },
    { cols: "80", rows: Number.POSITIVE_INFINITY },
    { cols: 80 },
    { rows: 24 },
  ]) {
    const grid = { cols: args.cols, rows: args.rows };
    const canonical = accepts({ seat, isViewportResize: false, grid });
    expect<unknown>(read({ seat, ...args })).toEqual(canonical);
    expect<unknown>(read({ seat, ...args, viewport: "true" })).toEqual(canonical);
    expect<unknown>(read({ seat, ...args, viewport: true })).toEqual(
      accepts({ seat, isViewportResize: true, grid }),
    );
  }
});

test("a bad generation guard cannot silently turn into a plain kill", () => {
  const read = VERB_TABLE.kill.parseArguments;
  const seat = "builder-a";
  const maxLength = 1024;
  const label = "e".repeat(maxLength);
  const invalid = refusal("episodeLabel must be a string of 1 to 1024 characters");
  expect<unknown>(read({ seat })).toEqual(accepts({ seat, episodeLabel: undefined }));
  expect<unknown>(read({ seat, episodeLabel: label })).toEqual(accepts({ seat, episodeLabel: label }));
  for (const episodeLabel of ["", `${label}e`, null]) {
    expect<unknown>(read({ seat, episodeLabel })).toEqual(invalid);
  }
  expect<unknown>(read({ episodeLabel: "" })).toEqual(refusal("missing seat"));
});
