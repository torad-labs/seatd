import { expect, test } from "bun:test";
import { DEFAULT_WEB_PORT, parseWebOptions } from "./web-options.policy.ts";

test("a default listener is loopback-only and invalid roots, ports and origins are refused", () => {
  expect(parseWebOptions(["link"]).isControl).toBe(false);
  const serve = parseWebOptions(["serve"]);
  expect(serve.hostname).toBe("127.0.0.1");
  expect(serve.port).toBe(DEFAULT_WEB_PORT);
  expect(serve.publicOrigin).toBe("http://127.0.0.1:8789");
  for (const args of [
    ["serve", "--root", "relative"],
    ["serve", "--port", "65536"],
    ["serve", "--public-origin", "https://u:p@h"],
    ["serve", "--public-origin", "https://host/panel"],
    ["serve", "--public-origin", "https://host/?token=x"],
    ["serve", "--port", "8888", "--port", "9999"],
    ["link", "--root"],
    ["link", "--unknown"],
  ]) {
    expect(() => parseWebOptions(args)).toThrow();
  }
});

test("control links require explicit authority and enforce the daemon role syntax", () => {
  const options = parseWebOptions(["link", "--control", "--role", "operator", "--root", "/tmp/fleet"]);
  expect(options.isControl).toBe(true);
  expect(options.role).toBe("operator");
  expect(options.root).toBe("/tmp/fleet");
  expect(() => parseWebOptions(["serve", "--control"])).toThrow();
  expect(() => parseWebOptions(["link", "--role", "../host"])).toThrow();
  const longest = `r${"a".repeat(LONGEST_ROLE_LENGTH - 1)}`;
  expect(parseWebOptions(["link", "--role", "host"]).role).toBe("host");
  expect(parseWebOptions(["link", "--role", "ci-runner2"]).role).toBe("ci-runner2");
  expect(parseWebOptions(["link", "--role", longest]).role).toBe(longest);
  for (const role of ["my_role", "9x", "-x", "Host", `${longest}a`, "seat", "attach"]) {
    expect(() => parseWebOptions(["link", "--role", role])).toThrow("--role must name a daemon token role");
  }
});

/** The longest role name the daemon takes (apps/feature-daemon/src/kernel/principal.ts). */
const LONGEST_ROLE_LENGTH = 32;
