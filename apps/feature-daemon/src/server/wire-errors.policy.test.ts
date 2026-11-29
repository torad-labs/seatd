import { describe, expect, test } from "bun:test";
import { invalidSeatNameFailure, screenGoneFailure, seatUnknownFailure } from "@seatd/protocol/wire-refusals";
import {
  denialFailure,
  guardFailure,
  idleTimeoutFailure,
  observerCapFailure,
  quiesceGateFailure,
  quiesceRefusedFailure,
  spawnAdmissionFailure,
  tokenRefusalFailure,
  unknownVerbFailure,
} from "./wire-errors.policy.ts";

describe("token refusals", () => {
  test("an unknown token is denied with the legacy text", () => {
    expect(tokenRefusalFailure("invalidToken")).toEqual({
      code: "PRINCIPAL_DENIED",
      reason: "invalid or missing token",
    });
  });
  test("a replayed token is denied with the legacy text", () => {
    expect(tokenRefusalFailure("alreadyConnected")).toEqual({
      code: "PRINCIPAL_DENIED",
      reason: "token already has an active connection",
    });
  });
});

describe("authorization denials", () => {
  test("an attach principal outside its verbs is denied as a principal", () => {
    expect(denialFailure("outsideAttachVerbs", "outside")).toEqual({
      code: "PRINCIPAL_DENIED",
      reason: "outside",
    });
  });
  test("an attach principal on another seat is denied as a principal", () => {
    expect(denialFailure("attachOtherSeat", "other")).toEqual({
      code: "PRINCIPAL_DENIED",
      reason: "other",
    });
  });
});

describe("guard violations", () => {
  test("an unknown verb is malformed and names itself", () => {
    expect(guardFailure("unknownVerb", "frobnicate")).toEqual({
      code: "MALFORMED",
      reason: "frobnicate is not a registered verb",
    });
  });
  test("a frame that is neither verb nor reply is malformed", () => {
    expect(guardFailure("neitherVerbNorOk", "spawn")).toEqual({
      code: "MALFORMED",
      reason: "frame is neither a verb nor a reply",
    });
  });
});

describe("gates", () => {
  test("quiesce closes every other verb with the legacy text", () => {
    expect(quiesceGateFailure()).toEqual({
      code: "BACKEND_DENIED",
      reason: "server is quiesced — not accepting new frames",
    });
  });
  test("a closed admission refuses spawns", () => {
    expect(spawnAdmissionFailure()).toEqual({
      code: "BACKEND_DENIED",
      reason: "spawn admission is closed",
    });
  });
  test("a quiesce outside serving names the state", () => {
    expect(quiesceRefusedFailure("quiesced")).toEqual({
      code: "BACKEND_DENIED",
      reason: "daemon is quiesced: quiesce refused",
    });
  });
  test("an unknown verb names itself", () => {
    expect(unknownVerbFailure("frobnicate")).toEqual({
      code: "BACKEND_DENIED",
      reason: "frobnicate is not a registered verb",
    });
  });
});

describe("seat failures", () => {
  test("a screen read on a gone seat names the screen", () => {
    expect(screenGoneFailure("ghost")).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "no screen for seat: ghost",
    });
  });
  test("a write on a gone seat names the seat", () => {
    expect(seatUnknownFailure("ghost")).toEqual({ code: "UNKNOWN_SEAT", reason: "unknown seat: ghost" });
  });
  test("a non-canonical seat name is an unknown seat", () => {
    expect(invalidSeatNameFailure("a:b")).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "unknown seat: a:b",
    });
  });
});

describe("observer caps and idle", () => {
  test("a full seat refuses subscribers", () => {
    expect(observerCapFailure("crowded", false)).toEqual({
      code: "BACKEND_DENIED",
      reason: "observer cap reached: crowded",
    });
  });
  test("a full seat refuses viewport attaches on the screen cap", () => {
    expect(observerCapFailure("crowded", true)).toEqual({
      code: "BACKEND_DENIED",
      reason: "screen observer cap reached: crowded",
    });
  });
  test("an idle connection is a backend denial", () => {
    expect(idleTimeoutFailure()).toEqual({
      code: "BACKEND_DENIED",
      reason: "authenticated idle timeout",
    });
  });
});
