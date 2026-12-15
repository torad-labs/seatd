import { expect, test } from "bun:test";
import { fieldsOf, requireRestrictivePolicy } from "./isolation-config.policy.ts";

const profile = {
  gateway: "test",
  workspace: "test",
  image: "registry.example/test:fixed",
  policy: "/policy",
  provisionTimeoutSeconds: 60,
  teardownTimeoutSeconds: 20,
};
test("profiles accept operator image references, never archives, hooks, endpoints or provider options", () => {
  expect(fieldsOf(profile)).toEqual(profile);
  for (const invalid of [
    { image: "file:rootfs" },
    { image: "rootfs.tar.gz" },
    { image: "local/rootfs.tar" },
    { image: "rootfs.tgz" },
    { image: "rootfs.tar.zst" },
    { image: "image.squashfs" },
    { image: "image.img" },
    { image: "registry:5000/project/guest" },
    { image: "guest" },
    { image: "registry.example/test@sha256:abc" },
    { image: "/tmp/rootfs" },
    { image: "../local" },
    { policy: "../policy" },
    { gateway: "http://host" },
    { workspace: "--all" },
    { flags: [] },
    { mounts: [] },
    { providers: [] },
    { hook: "run" },
    { provisionTimeoutSeconds: 0 },
  ]) {
    expect(() => fieldsOf({ ...profile, ...invalid })).toThrow();
  }
});
test("an OCI registry port is distinct from the required tag or sha256 digest", () => {
  const digestLength = 64;
  const digest = `@sha256:${"a".repeat(digestLength)}`;
  for (const image of ["guest:1", `registry:5000/project/guest${digest}`, `guest:fixed${digest}`]) {
    expect(fieldsOf({ ...profile, image }).image).toBe(image);
  }
});
test("policy requires explicit hard enforcement, no workdir, no network and no writable root", () => {
  const policy = JSON.parse(
    '{"version":1,"landlock":{"compatibility":"hard_requirement"},"filesystem_policy":{"include_workdir":false},"network_policies":{}}',
  );
  expect(() => requireRestrictivePolicy(policy)).not.toThrow();
  for (const raw of [
    '{"landlock":{"compatibility":"best_effort"}}',
    '{"network_policies":{"web":{}}}',
    '{"filesystem_policy":{}}',
    '{"filesystem_policy":{"include_workdir":true}}',
    '{"filesystem_policy":{"include_workdir":false,"read_write":["/"]}}',
    '{"filesystem_policy":{"include_workdir":false,"read_write":["/tmp/../"]}}',
  ]) {
    expect(() => requireRestrictivePolicy({ ...policy, ...JSON.parse(raw) })).toThrow();
  }
});
