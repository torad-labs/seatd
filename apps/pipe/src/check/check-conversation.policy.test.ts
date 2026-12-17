import { expect, test } from "bun:test";
import { conversationPathsOf, isConversationPath } from "./check-conversation.policy.ts";

/*
 * Which of the agent's files a run removes when it ends. This protects that only the conversation the run created is
 * named, by its plain id, at paths whose last part is that id; that a path or an id that could reach anything else
 * names nothing.
 */

const HOME = "/home/someone";
const ID = "19ee3648-a616-418d-b498-e5c1ff6a3248";

test("the conversation's own files are named under the person's home", () => {
  const paths = [
    "~/.agent/brain/{session}",
    "~/.agent/conversations/{session}.db",
    "/var/agent/{session}.pbtxt",
  ];

  expect(conversationPathsOf(paths, { id: ID, home: HOME })).toEqual([
    `${HOME}/.agent/brain/${ID}`,
    `${HOME}/.agent/conversations/${ID}.db`,
    `/var/agent/${ID}.pbtxt`,
  ]);
});

test("a path that could name more than one conversation's files names nothing", () => {
  for (const path of [
    "~/.agent/{session}/notes",
    "~/.agent/brain/{session}*",
    "~/.agent/brain/{session}.db.bak",
    "~/.agent/../{session}",
    ".agent/brain/{session}",
    "~/.agent/brain",
  ]) {
    expect(isConversationPath(path)).toBe(false);
  }
});

test("an id that is not a plain one, or no home, names nothing", () => {
  const paths = ["~/.agent/brain/{session}"];

  for (const id of ["..", "../brain", "a/b-c-d-e-f", "*", ""]) {
    expect(conversationPathsOf(paths, { id, home: HOME })).toEqual([]);
  }
  expect(conversationPathsOf(paths, { id: ID, home: "" })).toEqual([]);
});
