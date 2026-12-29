import { describe, expect, test } from "bun:test";
import { CORE_VERB_ACCESS } from "@seatd/protocol/verb-spec";
import { verbSpecOf } from "@seatd/protocol/verbs";
import { seatNamed } from "#kernel/_seat-names.ts";
import { intersectRealms } from "#kernel/realm.policy.ts";
import type { ScopedRealm } from "#kernel/realm.types.ts";
import { createFixture, expectOk } from "./_access-world.ts";
import { authorize } from "./authorization.policy.ts";
import type { AuthorizationDecision, AuthorizationRequest, CallAccess } from "./authorization.types.ts";
import { authorizeScopedRealm } from "./realm-authority.policy.ts";

function connect(
  realm: ScopedRealm,
): (request: Omit<AuthorizationRequest, "principal" | "realm">) => AuthorizationDecision {
  const { access } = createFixture();
  const token = access.mintSeatToken(seatNamed(realm.seat));
  const principal = expectOk(access.authenticate(token));
  return (request: Omit<AuthorizationRequest, "principal" | "realm">): AuthorizationDecision =>
    access.authorize({ ...request, realm, principal });
}

const OBSERVE: CallAccess = CORE_VERB_ACCESS.observeWatch;
const SHARED_SERVICE: CallAccess = CORE_VERB_ACCESS.sharedSelf;
const PARTITIONED: CallAccess = verbSpecOf("spawn").access;
const EXCLUSIVE: CallAccess = verbSpecOf("kill").access;
const EXCLUSIVE_SELF: CallAccess = verbSpecOf("submit").access;
const ADMIN_NON_HOST: CallAccess = {
  callers: "everyone",
  attach: "never",
  mode: "admin",
  targetRelations: ["owned-child", "granted"],
};
const HOST_ONLY: CallAccess = verbSpecOf("isolationStatus").access;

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
  const request = connect(realm);
  const read = verbSpecOf("readScreen");
  const observer = expectOk(read.parseArguments({ seat: "observer-seat" }));
  expect(request({ verb: "readScreen", access: read.access, target: seatNamed(observer.seat) }).kind).toBe(
    "allowed",
  );
  const write = verbSpecOf("write");
  const input = expectOk(write.parseArguments({ seat: realm.seat, bytes: "hello" }));
  expect(request({ verb: "write", access: write.access, target: seatNamed(input.seat) })).toMatchObject({
    kind: "denied",
    realmRefusal: { requiredMode: "exclusive" },
  });
  expect(request({ verb: "kill", access: EXCLUSIVE_SELF, target: seatNamed(realm.seat) })).toMatchObject({
    kind: "denied",
    realmRefusal: { requiredMode: "exclusive" },
  });
  expect(request({ verb: "isolationStatus", access: HOST_ONLY, target: undefined })).toMatchObject({
    kind: "denied",
    realmRefusal: { requiredMode: "host" },
  });
});

test("a delegated peer retains only partitions common to both credentials, regardless of order", () => {
  const peer: ScopedRealm = {
    ...BASE_REALM,
    grants: [
      { target: "*", mode: "partitioned", partition: "one" },
      { target: "*", mode: "partitioned", partition: "two" },
      { target: "index", mode: "partitioned", partition: "one" },
      { target: "index", mode: "partitioned", partition: "two" },
    ],
  };
  const realm = intersectRealms(
    {
      ...BASE_REALM,
      grants: [
        { target: "*", mode: "exclusive" },
        { target: "index", mode: "exclusive" },
      ],
    },
    peer,
  );
  if (realm.kind !== "scoped") {
    throw new Error("Delegated scope was lost");
  }
  const request = connect(realm);
  const spawn = (group: string): AuthorizationDecision => {
    const spec = verbSpecOf("spawn");
    const args = expectOk(spec.parseArguments({ seat: "index", provider: "cat", group }));
    return request({ verb: "spawn", access: spec.access, target: undefined, partition: args.group });
  };
  expect(spawn("two").kind).toBe("allowed");
  expect(spawn("one").kind).toBe("allowed");
  expect(spawn("three")).toMatchObject({
    kind: "denied",
    realmRefusal: { target: "spawn", howToGrant: expect.stringContaining("parent port") },
  });
  expect(
    request({ verb: "kill", access: EXCLUSIVE, target: seatNamed("index"), partition: "two" }).kind,
  ).toBe("denied");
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
        target: seatNamed("sibling-secret"),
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
        access: CORE_VERB_ACCESS.observeWatchFiltered,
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
