import { expect, test } from "bun:test";
import { WORKSPACE_LIMITS } from "@seatd/protocol/workspace.types";
import { createWebAccessStore } from "./web-access.memory.ts";

const CREDENTIAL_LENGTH = 64;
const HEX_RADIX = 16;
const INVITATION_LIFETIME_MS = 60_000;
const SESSION_LIFETIME_MS = 28_800_000;
const MAX_INVITATIONS = 32;
const MAX_SESSIONS = 64;
const MAX_WORKSPACE_VIEWERS = 4;
const MAX_OBSERVERS: number = MAX_WORKSPACE_VIEWERS * (WORKSPACE_LIMITS.panes + 1);

function createWorld(): {
  readonly access: ReturnType<typeof createWebAccessStore>;
  advance(milliseconds: number): void;
} {
  let now = 1000;
  let sequence = 0;
  return {
    access: createWebAccessStore({
      now: () => now,
      isEqualCredential: (candidate: string, expected: string): boolean => candidate === expected,
      credential: () => {
        sequence += 1;
        return sequence.toString(HEX_RADIX).padStart(CREDENTIAL_LENGTH, "0");
      },
    }),
    advance(milliseconds: number): void {
      now += milliseconds;
    },
  };
}

test("exchanges an invitation once without exposing its daemon role token", () => {
  const { access } = createWorld();
  const invitation = access.invite("observer", "watch");
  const session = access.exchange(invitation.credential);
  if (session === undefined) {
    throw new Error("Expected invitation to exchange");
  }
  expect(session).toMatchObject({ role: "observer", mode: "watch" });
  expect(session?.credential).not.toBe(invitation.credential);
  expect(access.exchange(invitation.credential)).toBeUndefined();
  expect(access.authenticate(invitation.credential)).toBeUndefined();
  expect(access.authenticate(session?.credential ?? "")).toEqual({
    role: "observer",
    mode: "watch",
    expiresAt: session?.expiresAt,
  });
});

test("expires invitations and established sessions", () => {
  const world = createWorld();
  const expired = world.access.invite("host", "control");
  world.advance(INVITATION_LIFETIME_MS);
  expect(world.access.exchange(expired.credential)).toBeUndefined();
  const invitation = world.access.invite("host", "control");
  const session = world.access.exchange(invitation.credential);
  let hasDisconnected = false;
  world.access.observe(session?.credential ?? "", () => {
    hasDisconnected = true;
  });
  world.advance(SESSION_LIFETIME_MS);
  expect(world.access.authenticate(session?.credential ?? "")).toBeUndefined();
  expect(hasDisconnected).toBe(true);
});

test("revokes outstanding invitations and disconnects all observers without touching seats", () => {
  const { access } = createWorld();
  const session = access.exchange(access.invite("host", "watch").credential);
  const invitation = access.invite("host", "control");
  const disconnected: string[] = [];
  const unobserve = access.observe(session?.credential ?? "", () => disconnected.push("closed-tab"));
  unobserve?.();
  access.observe(session?.credential ?? "", () => disconnected.push("first"));
  access.observe(session?.credential ?? "", () => disconnected.push("second"));
  expect(access.revoke()).toBe(2);
  expect(disconnected).toEqual(["first", "second"]);
  expect(access.authenticate(session?.credential ?? "")).toBeUndefined();
  expect(access.exchange(invitation.credential)).toBeUndefined();
});

test("bounds outstanding invitations and sessions while allowing expired slots to be reused", () => {
  const world = createWorld();
  for (let count = 0; count < MAX_INVITATIONS; count += 1) {
    world.access.invite("host", "watch");
  }
  expect(() => world.access.invite("host", "watch")).toThrow("Too many");
  world.advance(INVITATION_LIFETIME_MS);
  expect(world.access.invite("host", "watch").mode).toBe("watch");
  for (let count = 0; count < MAX_SESSIONS; count += 1) {
    const invitation = world.access.invite("host", "watch");
    expect(world.access.exchange(invitation.credential)).toBeDefined();
  }
  const overflow = world.access.invite("host", "watch");
  expect(world.access.exchange(overflow.credential)).toBeUndefined();
  world.advance(SESSION_LIFETIME_MS);
  expect(world.access.exchange(world.access.invite("host", "watch").credential)).toBeDefined();
});

test("supports four full workspace viewers while bounding and independently revoking sessions", () => {
  const { access } = createWorld();
  const first = access.exchange(access.invite("host", "watch").credential);
  const second = access.exchange(access.invite("observer", "watch").credential);
  const closed: number[] = [];
  let release: (() => void) | undefined;
  for (let index = 0; index < MAX_OBSERVERS; index += 1) {
    const unobserve = access.observe(first?.credential ?? "", () => closed.push(index));
    expect(unobserve).toBeDefined();
    release ??= unobserve;
  }
  expect(
    access.observe(first?.credential ?? "", () => {
      throw new Error("An over-cap observer must not be registered");
    }),
  ).toBeUndefined();
  release?.();
  expect(access.observe(first?.credential ?? "", () => closed.push(MAX_OBSERVERS))).toBeDefined();
  expect(access.revokeSession(first?.credential ?? "")).toBe(true);
  expect(closed).toHaveLength(MAX_OBSERVERS);
  expect(new Set(closed).size).toBe(MAX_OBSERVERS);
  expect(access.authenticate(second?.credential ?? "")).toMatchObject({ role: "observer" });
  expect(access.revokeSession(first?.credential ?? "")).toBe(false);
});
