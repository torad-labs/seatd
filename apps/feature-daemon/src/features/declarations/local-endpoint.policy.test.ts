import { describe, expect, test } from "bun:test";
import { isLocalEndpoint } from "./local-endpoint.policy.ts";

const LOOPBACK_ORIGIN = "http://127.0.0.1:8080";

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const C0_COUNT = 32;

describe("a local seat's endpoint stays on this machine", () => {
  test("only an absolute unix socket path is local", () => {
    expect(isLocalEndpoint("unix:/run/model.sock")).toBe(true);
    expect(isLocalEndpoint("unix:run/model.sock")).toBe(false);
  });

  test("only an exact loopback authority with a numeric port is local in either scheme", () => {
    const impostors = ["localhost.evil.example", "127.0.0.2", "10.0.0.5", "user@127.0.0.1"];
    for (const scheme of ["http", "https"]) {
      const prefix = `${scheme}://`;
      const hosts = [...LOOPBACK_HOSTS, ...impostors];
      expect(hosts.filter((host) => isLocalEndpoint(`${prefix}${host}:8080`))).toEqual(LOOPBACK_HOSTS);
      for (const host of LOOPBACK_HOSTS) {
        const origin = prefix + host;
        const suffixes = [
          "",
          ":",
          ":80a",
          ":8080@evil.example",
          ":443/v1?x=1#y",
          ":8080/v1@evil",
          ":8080?user=@evil",
          ":8080#@evil",
        ];
        expect(
          suffixes.filter((suffix) => isLocalEndpoint(origin + suffix)),
          origin,
        ).toEqual([":443/v1?x=1#y", ":8080/v1@evil", ":8080?user=@evil", ":8080#@evil"]);
      }
    }
  });

  test("the scheme must be present, supported and lowercase", () => {
    expect(isLocalEndpoint("")).toBe(false);
    expect(isLocalEndpoint("127.0.0.1:8080")).toBe(false);
    expect(isLocalEndpoint("ftp://127.0.0.1:21")).toBe(false);
    expect(isLocalEndpoint(LOOPBACK_ORIGIN.toUpperCase())).toBe(false);
  });

  test("no C0 control or DEL can travel even in an otherwise valid path", () => {
    const controls = [...Array.from({ length: C0_COUNT }, (_, code) => String.fromCodePoint(code)), "\u007f"];
    expect(controls.filter((control) => isLocalEndpoint(`${LOOPBACK_ORIGIN}/v1${control}`))).toEqual([]);
    expect(controls.filter((control) => isLocalEndpoint(`unix:/run/${control}model.sock`))).toEqual([]);
  });
});
