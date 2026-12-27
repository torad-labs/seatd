import { describe, expect, test } from "bun:test";
import {
  bindingModeAllows,
  intersectRealms,
  isPathInsideWorkspace,
  isSeatVisibleToRealm,
  normalizeAbsolutePath,
} from "./realm.policy.ts";
import { ROOT_REALM, type ScopedRealm } from "./realm.types.ts";

const NEXT_REVISION = 3;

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
  ],
};

describe("K2 monotonic realm intersection (tokenRealm ∩ peerRealm)", () => {
  test("root intersected with scoped never widens the scoped realm", () => {
    expect(intersectRealms(ROOT_REALM, ROOT_REALM)).toEqual(ROOT_REALM);
    expect(intersectRealms(ROOT_REALM, BASE_REALM)).toEqual(BASE_REALM);
    expect(intersectRealms(BASE_REALM, ROOT_REALM)).toEqual(BASE_REALM);
  });

  test("cross-seat scoped intersection clears self seat and narrows children, grants, and workspace", () => {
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
      seat: "",
      revision: NEXT_REVISION,
      workspaceDir: "/work/tenant-a/sub",
      ownedChildren: ["child-1"],
      grants: [
        { target: "leased-seat", mode: "observe" },
        { target: "service-seat", mode: "shared-service" },
      ],
    });
  });

  test("disjoint workspaces intersect to undefined and visibility hides siblings", () => {
    const other: ScopedRealm = { ...BASE_REALM, workspaceDir: "/work/tenant-b" };
    const result = intersectRealms(other, BASE_REALM);
    expect(result).toMatchObject({ kind: "scoped", seat: "worker-a" });
    expect("workspaceDir" in result).toBe(false);
    expect(isSeatVisibleToRealm(ROOT_REALM, "sibling-secret")).toBe(true);
    expect(isSeatVisibleToRealm(BASE_REALM, "sibling-secret")).toBe(false);
    expect(isSeatVisibleToRealm(BASE_REALM, "observer-seat")).toBe(true);
    expect(isSeatVisibleToRealm(BASE_REALM, "partition-seat")).toBe(false);
    expect(isSeatVisibleToRealm(BASE_REALM, "partition-seat", "team-b")).toBe(false);
    expect(isSeatVisibleToRealm(BASE_REALM, "partition-seat", "team-a")).toBe(true);
    expect(normalizeAbsolutePath("/work/tenant-a/logs/../out.log")).toBe("/work/tenant-a/out.log");
    expect(isPathInsideWorkspace("/work/tenant-a/../tenant-b/out.log", "/work/tenant-a")).toBe(false);
    expect(bindingModeAllows("admin", "exclusive")).toBe(true);
    expect(bindingModeAllows("observe", "shared-service")).toBe(false);
  });
});
