import { expect, test } from "bun:test";
import { resolveCommandName } from "./command-alias.policy.ts";
import { suggestCommand, suggestFlag } from "./suggest.policy.ts";

test("near spellings resolve to canonical commands and families, unrelated words get no guess", () => {
  expect(suggestCommand("send-mesage")).toBe("send-message");
  expect(suggestCommand("seatProcesCheck")).toBe("seat-process-check");
  expect(suggestCommand("lsit")).toBe("list");
  expect(suggestCommand("hlep")).toBe("help");
  expect(suggestCommand("inbx")).toBe("inbox");
  expect(suggestCommand("workspce")).toBe("workspace");
  // Prefix and then stable spelling order break distance ties.
  expect(suggestCommand("typ")).toBe("type");
  expect(suggestCommand("rspawn")).toBe("respawn");
  expect(suggestCommand("frobnicate")).toBeUndefined();
});

test("suggests familiar shell equivalents without making them aliases", () => {
  expect(suggestCommand("ls")).toBe("list");
  expect(suggestCommand("listSeats")).toBe("list");
  expect(suggestCommand("rm")).toBe("stop");
  expect(suggestCommand("kill")).toBe("stop");
  expect(resolveCommandName("kill")).toBeUndefined();
  expect(suggestCommand("read")).toBe("read-screen");
  expect(suggestCommand("screen")).toBe("read-screen");
  expect(suggestCommand("peek")).toBe("read-screen");
  expect(suggestCommand("inspect")).toBe("status");
});

test("only applicable or global flags are suggested, never exact matches", () => {
  expect(suggestFlag("sendMessage", "--verbatm")).toBe("--verbatim");
  expect(suggestFlag("list", "--provder")).toBeUndefined();
  expect(suggestFlag("declare", "--provder")).toBe("--provider");
  expect(suggestFlag("list", "--no-clor")).toBe("--no-color");
  expect(suggestFlag("list", "--remtoe")).toBe("--remote");
  expect(suggestFlag("list", "--hlp")).toBe("--help");
  expect(suggestFlag("list", "--rot")).toBe("--root");
  expect(suggestFlag("list", "--colr")).toBe("--color");
  expect(suggestFlag("sendMessage", "--json")).toBeUndefined();
});
