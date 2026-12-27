import { describe, expect, test } from "bun:test";
import { intersectRealms } from "#kernel/realm.policy.ts";
import type { ScopedRealm } from "#kernel/realm.types.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { authorize } from "./authorization.policy.ts";
import type { CallAccess } from "./authorization.types.ts";
import { authorizeScopedRealm } from "./realm-authority.policy.ts";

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

describe("K2 observe and shared-service binding modes", () => {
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

test("a managed identity carries no implicit self control or host authority", () => {
  const realm: ScopedRealm = { ...BASE_REALM, explicitOnly: true, ownedChildren: [] };
  const principal = { kind: "seat", seat: seat(realm.seat) } as const;
  expect(authorize({ realm, principal, verb: "kill", access: EXCLUSIVE_SELF, target: principal.seat }))
    .toMatchObject({ kind: "denied", realmRefusal: { requiredMode: "exclusive" } });
  expect(authorize({ realm, principal, verb: "readScreen", access: OBSERVE, target: seat("observer-seat") }).kind)
    .toBe("allowed");
  expect(authorize({ realm, principal, verb: "shutdown", access: HOST_ONLY, target: undefined }))
    .toMatchObject({ kind: "denied", realmRefusal: { requiredMode: "host" } });
});

test("a delegated peer retains only partitions common to both credentials, regardless of order", () => {
  const peer: ScopedRealm = {
    ...BASE_REALM,
    grants: [
      { target: "index", mode: "partitioned", partition: "one" },
      { target: "index", mode: "partitioned", partition: "two" },
    ],
  };
  const realm = intersectRealms({ ...BASE_REALM, grants: [{ target: "index", mode: "exclusive" }] }, peer);
  if (realm.kind !== "scoped") {
    throw new Error("Delegated scope was lost");
  }
  const check = { realm, verb: "write", access: PARTITIONED, target: "index" };
  expect(authorizeScopedRealm({ ...check, partition: "two" }).kind).toBe("allowed");
  expect(authorizeScopedRealm({ ...check, partition: "one" }).kind).toBe("allowed");
  expect(authorizeScopedRealm({ ...check, partition: "three" })).toMatchObject({
    kind: "denied",
    realmRefusal: { target: "index", howToGrant: expect.stringContaining("parent port") },
  });
  expect(authorizeScopedRealm({ ...check, access: EXCLUSIVE, partition: "two" }).kind).toBe("denied");
});

describe("K2 partitioned, exclusive, and admin modes", () => {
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
  });
});

describe("K2 sibling, output destination, untargeted observe, and partition guards", () => {
  test("sibling seats and outside-workspace outputs are refused with howToGrant", () => {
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
    ).toMatchObject({ kind: "denied", realmRefusal: { howToGrant: expect.stringContaining("workspace") } });
  });
});

describe("K2 untargeted observe and partition guards", () => {
  test("unfiltered untargeted observe and omitted partitions are refused", () => {
    expect(
      authorizeScopedRealm({ realm: BASE_REALM, verb: "processEvents", access: OBSERVE, target: undefined }),
    ).toMatchObject({ kind: "denied", realmRefusal: { requiredMode: "observe", target: "processEvents" } });
    expect(
      authorizeScopedRealm({
        realm: BASE_REALM,
        verb: "list",
        access: { ...OBSERVE, isRealmFiltered: true },
        target: undefined,
      }).kind,
    ).toBe("allowed");
    const partitionedRealm: ScopedRealm = {
      ...BASE_REALM,
      grants: [{ target: "*", mode: "partitioned", partition: "team-a" }],
    };
    expect(
      authorizeScopedRealm({
        realm: partitionedRealm,
        verb: "spawn",
        access: PARTITIONED,
        target: undefined,
      }).kind,
    ).toBe("denied");
    expect(
      authorizeScopedRealm({
        realm: partitionedRealm,
        verb: "spawn",
        access: PARTITIONED,
        target: undefined,
        partition: "team-a",
      }).kind,
    ).toBe("allowed");
  });
});
