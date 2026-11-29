import { expect, test } from "bun:test";
import { suggestCommand, suggestFlag } from "./suggest.policy.ts";

test("suggests the canonical command for misspellings of either spelling", () => {
  expect(suggestCommand("send-mesage")).toBe("send-message");
  expect(suggestCommand("sendMesage")).toBe("send-message");
  expect(suggestCommand("seatProcesCheck")).toBe("seat-process-check");
  expect(suggestCommand("lsit")).toBe("list");
});

test("suggests familiar shell equivalents without making them aliases", () => {
  expect(suggestCommand("ls")).toBe("list");
  expect(suggestCommand("listSeats")).toBe("list");
  expect(suggestCommand("rm")).toBe("stop");
  expect(suggestCommand("kill")).toBe("stop");
  expect(suggestCommand("read")).toBe("read-screen");
  expect(suggestCommand("screen")).toBe("read-screen");
  expect(suggestCommand("peek")).toBe("read-screen");
  expect(suggestCommand("inspect")).toBe("status");
});

test("does not guess a command for unrelated words", () => {
  expect(suggestCommand("frobnicate")).toBeUndefined();
});

test("suggests only flags the invoked command accepts", () => {
  expect(suggestFlag("start", "--provder")).toBe("--provider");
  expect(suggestFlag("sendMessage", "--verbatm")).toBe("--verbatim");
  expect(suggestFlag("list", "--provder")).toBeUndefined();
});

test("suggests help and subcommand families", () => {
  expect(suggestCommand("hlep")).toBe("help");
  expect(suggestCommand("inbx")).toBe("inbox");
  expect(suggestCommand("workspce")).toBe("workspace");
});

test("breaks distance ties by prefix and then a stable spelling order", () => {
  expect(suggestCommand("typ")).toBe("type");
  expect(suggestCommand("rspawn")).toBe("respawn");
});

test("suggests the global options regardless of the invoked command", () => {
  expect(suggestFlag("list", "--jsno")).toBe("--json");
  expect(suggestFlag("list", "--no-clor")).toBe("--no-color");
  expect(suggestFlag("list", "--remtoe")).toBe("--remote");
  expect(suggestFlag("list", "--hlp")).toBe("--help");
  expect(suggestFlag("list", "--rot")).toBe("--root");
  expect(suggestFlag("list", "--colr")).toBe("--color");
  expect(suggestFlag("sendMessage", "--json")).toBeUndefined();
});
