import { describe, expect, test } from "bun:test";
import {
  bindingModeAllows,
  intersectRealms,
  isPathInsideWorkspace,
  isSeatVisibleToRealm,
  normalizeAbsolutePath,
} from "#kernel/realm.policy.ts";
import { ROOT_REALM, type ScopedRealm } from "#kernel/realm.types.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { authorize } from "./authorization.policy.ts";
import type { CallAccess } from "./authorization.types.ts";
import { authorizeScopedRealm } from "./realm-authority.policy.ts";

const NEXT_REVISION = 3;

function seat(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad test seat ${raw}`);
  }
  return parsed.value;
}

const OBSERVE: CallAccess = {
  callers: "everyone",
  attach: "never",
  mode: "observe",
  targetRelations: ["self", "owned-child", "granted"],
};
const SHARED_SERVICE: CallAccess = {
  callers: "everyone",
  attach: "never",
  mode: "shared-service",
  targetRelations: ["self", "owned-child", "granted"],
};
const PARTITIONED: CallAccess = {
  callers: "everyone",
  attach: "never",
  mode: "partitioned",
  targetRelations: ["owned-child", "granted"],
};
const EXCLUSIVE: CallAccess = {
  callers: "everyone",
  attach: "never",
  mode: "exclusive",
  targetRelations: ["owned-child", "granted"],
};
const EXCLUSIVE_SELF: CallAccess = {
  callers: "everyone",
  attach: "never",
  mode: "exclusive",
  targetRelations: ["self", "owned-child", "granted"],
};
const ADMIN_NON_HOST: CallAccess = {
  callers: "everyone",
  attach: "never",
  mode: "admin",
  targetRelations: ["owned-child", "granted"],
};
const HOST_ONLY: CallAccess = {
  callers: "hostOnly",
  attach: "never",
  mode: "admin",
  targetRelations: ["host"],
};

const BASE_REALM: ScopedRealm = {
  kind: "scoped",
  realmId: "run-1:realm-a",
  seat: "worker-a",
  revision: 1,
  workspaceDir: "/work/tenant-a",
  ownedChildren: ["child-1"],
  grants: [
    { target: "observer-seat", mode: "observe" },
    { target: "service-seat", mode: "shared-service" },
    { target: "partition-seat", mode: "partitioned", partition: "team-a" },
    { target: "leased-seat", mode: "exclusive" },
    { target: "maint-seat", mode: "admin" },
  ],
};

describe("K2 monotonic realm intersection (tokenRealm ∩ peerRealm)", () => {
  test("root intersected with root stays root; root intersected with scoped stays scoped", () => {
    expect(intersectRealms(ROOT_REALM, ROOT_REALM)).toEqual(ROOT_REALM);
    expect(intersectRealms(ROOT_REALM, BASE_REALM)).toEqual(BASE_REALM);
    expect(intersectRealms(BASE_REALM, ROOT_REALM)).toEqual(BASE_REALM);
  });

  test("intersecting two scoped realms narrows children, grants, modes, and workspace", () => {
    const tokenRealm: ScopedRealm = {
      kind: "scoped",
      realmId: "run-1:token-realm",
      seat: "other-seat",
      revision: NEXT_REVISION,
      workspaceDir: "/work/tenant-a/sub",
      ownedChildren: ["child-1", "child-2"],
      grants: [
        { target: "leased-seat", mode: "observe" },
        { target: "service-seat", mode: "shared-service" },
        { target: "partition-seat", mode: "partitioned", partition: "team-b" },
        { target: "token-only", mode: "exclusive" },
      ],
    };
    expect(intersectRealms(tokenRealm, BASE_REALM)).toEqual({
      kind: "scoped",
      realmId: BASE_REALM.realmId,
      seat: BASE_REALM.seat,
      revision: NEXT_REVISION,
      workspaceDir: "/work/tenant-a/sub",
      ownedChildren: ["child-1"],
      grants: [
        { target: "leased-seat", mode: "observe" },
        { target: "service-seat", mode: "shared-service" },
      ],
    });
  });

  test("disjoint workspaces intersect to undefined", () => {
    const other: ScopedRealm = { ...BASE_REALM, workspaceDir: "/work/tenant-b" };
    const result = intersectRealms(other, BASE_REALM);
    expect(result).toMatchObject({ kind: "scoped" });
    expect("workspaceDir" in result).toBe(false);
  });
});

describe("K2 binding modes and target relations", () => {
  test("observe allows read/watch on granted target and refuses mutations with howToGrant", () => {
    expect(
      authorizeScopedRealm({
        realm: BASE_REALM,
        verb: "readScreen",
        access: OBSERVE,
        target: "observer-seat",
      }).kind,
    ).toBe("allowed");
    expect(
      authorizeScopedRealm({ realm: BASE_REALM, verb: "kill", access: EXCLUSIVE, target: "observer-seat" }),
    ).toMatchObject({
      kind: "denied",
      denial: "realmDenied",
      realmRefusal: {
        heldRealm: "run-1:realm-a",
        requiredMode: "exclusive",
        target: "observer-seat",
        howToGrant: expect.stringContaining("Upgrade grant"),
      },
    });
  });

  test("shared-service submits work but never stops or exclusively mutates the service", () => {
    expect(
      authorizeScopedRealm({
        realm: BASE_REALM,
        verb: "sendMessage",
        access: SHARED_SERVICE,
        target: "service-seat",
      }).kind,
    ).toBe("allowed");
    expect(
      authorizeScopedRealm({ realm: BASE_REALM, verb: "stop", access: EXCLUSIVE, target: "service-seat" }),
    ).toMatchObject({
      kind: "denied",
      realmRefusal: { requiredMode: "exclusive", target: "service-seat" },
    });
  });
});

describe("K2 partitioned, exclusive, admin, and sibling isolation", () => {
  test("partitioned acts only inside its assigned partition and never mutates exclusively", () => {
    expect(
      authorizeScopedRealm({
        realm: BASE_REALM,
        verb: "groupSet",
        access: PARTITIONED,
        target: "partition-seat",
        partition: "team-a",
      }).kind,
    ).toBe("allowed");
    expect(
      authorizeScopedRealm({
        realm: BASE_REALM,
        verb: "groupSet",
        access: PARTITIONED,
        target: "partition-seat",
        partition: "team-b",
      }).kind,
    ).toBe("denied");
    expect(
      authorizeScopedRealm({
        realm: BASE_REALM,
        verb: "kill",
        access: EXCLUSIVE,
        target: "partition-seat",
        partition: "team-a",
      }).kind,
    ).toBe("denied");
  });
});

describe("K2 exclusive and admin modes", () => {
  test("exclusive and admin modes never override hostOnly", () => {
    expect(
      authorizeScopedRealm({ realm: BASE_REALM, verb: "kill", access: EXCLUSIVE, target: "leased-seat" })
        .kind,
    ).toBe("allowed");
    expect(
      authorizeScopedRealm({ realm: BASE_REALM, verb: "kill", access: EXCLUSIVE, target: "child-1" }).kind,
    ).toBe("allowed");
    expect(
      authorizeScopedRealm({
        realm: BASE_REALM,
        verb: "quiesce",
        access: ADMIN_NON_HOST,
        target: "leased-seat",
      }).kind,
    ).toBe("denied");
    expect(
      authorizeScopedRealm({
        realm: BASE_REALM,
        verb: "recover",
        access: ADMIN_NON_HOST,
        target: "maint-seat",
      }).kind,
    ).toBe("allowed");
    expect(
      authorizeScopedRealm({
        realm: BASE_REALM,
        verb: "spawnIsolated",
        access: HOST_ONLY,
        target: "maint-seat",
      }),
    ).toMatchObject({
      kind: "denied",
      realmRefusal: { requiredMode: "host", howToGrant: expect.stringContaining("Root Realm") },
    });
    expect(bindingModeAllows("admin", "exclusive")).toBe(true);
    expect(bindingModeAllows("observe", "shared-service")).toBe(false);
  });
});

describe("K2 sibling isolation", () => {
  test("sibling seats without a grant are hidden and refused with howToGrant", () => {
    expect(isSeatVisibleToRealm(ROOT_REALM, "sibling-secret")).toBe(true);
    expect(isSeatVisibleToRealm(BASE_REALM, "worker-a")).toBe(true);
    expect(isSeatVisibleToRealm(BASE_REALM, "child-1")).toBe(true);
    expect(isSeatVisibleToRealm(BASE_REALM, "observer-seat")).toBe(true);
    expect(isSeatVisibleToRealm(BASE_REALM, "sibling-secret")).toBe(false);
    expect(
      authorize({
        principal: { kind: "host" },
        realm: BASE_REALM,
        verb: "readScreen",
        access: OBSERVE,
        target: seat("sibling-secret"),
      }),
    ).toMatchObject({
      kind: "denied",
      realmRefusal: { heldRealm: "run-1:realm-a", requiredMode: "observe", target: "sibling-secret" },
    });
  });
});

describe("K2 output destination confinement", () => {
  test("normalizes POSIX paths and blocks traversal outside workspaceDir", () => {
    expect(normalizeAbsolutePath("/work/tenant-a/logs/../out.log")).toBe("/work/tenant-a/out.log");
    expect(isPathInsideWorkspace("/work/tenant-a/out.log", "/work/tenant-a")).toBe(true);
    expect(isPathInsideWorkspace("/work/tenant-a/../tenant-b/out.log", "/work/tenant-a")).toBe(false);
    expect(isPathInsideWorkspace("/work/tenant-a-evil/out.log", "/work/tenant-a")).toBe(false);
    expect(isPathInsideWorkspace("/tmp/escape.log", "/work/tenant-a")).toBe(false);
    expect(
      authorizeScopedRealm({
        realm: BASE_REALM,
        verb: "logOutput",
        access: EXCLUSIVE_SELF,
        target: "child-1",
        outputPath: "/work/tenant-a/child.log",
      }).kind,
    ).toBe("allowed");
    expect(
      authorizeScopedRealm({
        realm: BASE_REALM,
        verb: "logOutput",
        access: EXCLUSIVE_SELF,
        target: "child-1",
        outputPath: "/work/tenant-a/../escape.log",
      }),
    ).toMatchObject({
      kind: "denied",
      realmRefusal: {
        target: "/work/tenant-a/../escape.log",
        howToGrant: expect.stringContaining("workspace"),
      },
    });
  });
});
