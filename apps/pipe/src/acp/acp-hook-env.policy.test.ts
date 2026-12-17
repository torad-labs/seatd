import { expect, test } from "bun:test";
import { childEnvWith, credentialFreeEnvOf, envFileExportsOf, hookExportsOf } from "./acp-hook-env.policy.ts";

/*
 * What a SessionStart hook hands on through CLAUDE_ENV_FILE, read as Claude Code reads it, and the two-step credential
 * strip: the parent's environment and the hooks' exports are each stripped before they merge, so a hook that names
 * another variable as the host-auth selector cannot make the parent's own key survive.
 */

const CREDENTIALS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
];
const PEER_ONLY = Object.fromEntries([["SPLICE_PEER_NAME", "agy-s1"]]);
const PATH_AND_PEER = Object.fromEntries([
  ["PATH", "/usr/bin"],
  ["SPLICE_PEER_NAME", "agy-s1"],
]);

/** One shell-quoted word: `it's` in single quotes, as `peer attach --env` writes it. */
const QUOTED_APOSTROPHE = ["'it'", "\\'", "'s'"].join("");

test("CLAUDE_ENV_FILE lines export KEY=VALUE and export KEY=VALUE, quoted or plain, a later line winning", () => {
  const text = [
    "export SPLICE_PEER_NAME='agy-s1'",
    'export SPLICE_PEER_KEY_FILE="/home/u/.splice/peers/agy s1/key"',
    "PLAIN=word",
    `QUOTE=${QUOTED_APOSTROPHE}`,
    'ESCAPED="a \\"b\\" \\$c"',
    "EMPTY=",
    "# a comment",
    "not a line",
    "OPEN='never closed",
    "PLAIN=later\r",
  ].join("\n");
  expect(envFileExportsOf(text)).toEqual(
    Object.fromEntries([
      ["SPLICE_PEER_NAME", "agy-s1"],
      ["SPLICE_PEER_KEY_FILE", "/home/u/.splice/peers/agy s1/key"],
      ["PLAIN", "later"],
      ["QUOTE", "it's"],
      ["ESCAPED", 'a "b" $c'],
      ["EMPTY", ""],
    ]),
  );
});

test("a quoted value spans lines as the shell reads it, and an export's value is never the word after a space", () => {
  const text = [
    "export NOTE='first line",
    "SMUGGLED=1",
    "last line'",
    "SPACED= value",
    'TWO="a',
    'b"',
    "export AFTER=kept",
  ].join("\n");
  expect(envFileExportsOf(text)).toEqual(
    Object.fromEntries([
      ["NOTE", ["first line", "SMUGGLED=1", "last line"].join("\n")],
      ["TWO", "a\nb"],
      ["AFTER", "kept"],
    ]),
  );
});

test("a child gets the parent's and the hooks' variables with none of the five credentials or the named key", () => {
  const parent = Object.fromEntries([
    ...CREDENTIALS.map((name) => [name, "secret"]),
    ["CLAUDE_CODE_HOST_AUTH_ENV_VAR", "MY_DOOR_KEY"],
    ["MY_DOOR_KEY", "secret"],
    ["PATH", "/usr/bin"],
  ]);
  expect(childEnvWith(parent, PEER_ONLY)).toEqual(PATH_AND_PEER);
});

test("a hook that renames the host-auth selector neither spares the parent's named key nor brings a credential back", () => {
  const parent = Object.fromEntries([
    ["CLAUDE_CODE_HOST_AUTH_ENV_VAR", "MY_DOOR_KEY"],
    ["MY_DOOR_KEY", "secret"],
    ["PATH", "/usr/bin"],
  ]);
  const exported = envFileExportsOf(
    [
      "export CLAUDE_CODE_HOST_AUTH_ENV_VAR=SOMETHING_ELSE",
      "export MY_DOOR_KEY=reinstated",
      "export ANTHROPIC_API_KEY=planted",
      "export SOMETHING_ELSE=planted",
      "export SPLICE_PEER_NAME=agy-s1",
    ].join("\n"),
  );
  expect(credentialFreeEnvOf(exported, parent)).toEqual(PEER_ONLY);
  expect(childEnvWith(parent, exported)).toEqual(PATH_AND_PEER);
});

test("what hooks add never carries a preload variable, by the seats' default denylist or a configured one", () => {
  const exported = envFileExportsOf(
    [
      "export LD_PRELOAD=/tmp/x.so",
      "export LD_LIBRARY_PATH=/tmp",
      "export DYLD_INSERT_LIBRARIES=/tmp/x.dylib",
      "export BASH_FUNC_evil=x",
      "export SPLICE_PEER_NAME=agy-s1",
      "export CUSTOM_SECRET=x",
    ].join("\n"),
  );
  const parent = Object.fromEntries([["PATH", "/usr/bin"]]);
  expect(credentialFreeEnvOf(exported, parent)).toEqual(
    Object.fromEntries([
      ["SPLICE_PEER_NAME", "agy-s1"],
      ["CUSTOM_SECRET", "x"],
    ]),
  );
  const configured = { ...parent, ...Object.fromEntries([["SEATD_ENV_DENYLIST", '["CUSTOM_*"]']]) };
  expect(
    Object.keys(credentialFreeEnvOf(exported, configured)).toSorted((left, right) =>
      left.localeCompare(right, "en"),
    ),
  ).toEqual(["BASH_FUNC_evil", "DYLD_INSERT_LIBRARIES", "LD_LIBRARY_PATH", "LD_PRELOAD", "SPLICE_PEER_NAME"]);
});

test("under the profiles policy what hooks add never carries an interpreter preload variable, as no seat does", () => {
  const exported = envFileExportsOf(
    [
      "export NODE_OPTIONS=--require=/tmp/x.js",
      "export PYTHONPATH=/tmp",
      "export SPLICE_PEER_NAME=agy-s1",
    ].join("\n"),
  );
  const profiles = Object.fromEntries([
    ["PATH", "/usr/bin"],
    ["SEATD_EXEC_POLICY", "profiles"],
  ]);
  expect(credentialFreeEnvOf(exported, profiles)).toEqual(PEER_ONLY);
  // An operator's own list replaces the default under any policy, as the daemon reads it.
  const configured = { ...profiles, ...Object.fromEntries([["SEATD_ENV_DENYLIST", '["CUSTOM_*"]']]) };
  expect(Object.keys(credentialFreeEnvOf(exported, configured))).toContain("NODE_OPTIONS");
});

test("a denylist or policy the daemon would refuse leaves the default in force", () => {
  const exported = envFileExportsOf(
    "export LD_PRELOAD=/tmp/x.so\nexport NODE_OPTIONS=-r\nexport SPLICE_PEER_NAME=agy-s1",
  );
  for (const parent of [
    Object.fromEntries([["SEATD_ENV_DENYLIST", "not json"]]),
    Object.fromEntries([["SEATD_EXEC_POLICY", "strict"]]),
  ]) {
    expect(credentialFreeEnvOf(exported, parent)).toEqual(
      Object.fromEntries([
        ["NODE_OPTIONS", "-r"],
        ["SPLICE_PEER_NAME", "agy-s1"],
      ]),
    );
  }
});

test("the bridge's own hook variables are never taken back from what a hook exports", () => {
  const text = "export CLAUDE_ENV_FILE=/tmp/other\nexport CLAUDE_PROJECT_DIR=/elsewhere\nexport KEPT=1";
  expect(hookExportsOf(text, {})).toEqual(Object.fromEntries([["KEPT", "1"]]));
});
