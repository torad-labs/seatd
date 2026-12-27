import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import { fragment } from "./fragments.ts";
import type { ControllerIntent, Source } from "./program-data.types.ts";

function library(intent: ControllerIntent): Source {
  return { name: "reader", initial: {}, reducers: [], rules: [{ id: "check", when: "opened", intent }] };
}
const failure = { kind: "stop", disposition: "failure" } as const;
const progress = { kind: "emit", port: "progress" } as const;
const wake = { kind: "awakeable", port: "ready", deadlineMs: 100, onExpire: failure } as const;

test("a library cannot abort its enclosing run through a nested menu or expiry", () => {
  const hidden: ControllerIntent[] = [
    failure,
    wake,
    {
      kind: "match",
      branches: [
        {
          intent: {
            kind: "choose",
            port: "action",
            context: [],
            options: { continue: progress, abort: failure },
          },
        },
      ],
    },
    { kind: "request", action: "submit", reads: {}, reply: { field: "reply", accepted: "accepted", wake } },
  ];
  for (const intent of hidden) {
    const part = fragment("child", library(intent));
    expect(() => compile("fragment", "desk", [part])).toThrow("child.check: hidden terminal");
    const inner = compile("fragment", "desk", [part], { terminals: ["child"] });
    expect(inner.rules[0]?.intent).toEqual(intent);
    expect(() => compile("fragment", "outer", [fragment("inner", inner)])).toThrow(
      "inner.child.check: hidden terminal",
    );
  }
  const desk = compile("fragment", "desk", [fragment("child", library(progress))]);
  expect(desk.rules[0]?.intent).toEqual(progress);
});

test("a sibling cannot declare a private read or extract one from a timeout", () => {
  const host = fragment("host", { ...library(progress), rules: [], initial: { grade: true } });
  const thief = library({
    ...wake,
    onExpire: { ...failure, evidence: { op: "state", path: ["host.grade"] } },
  });
  const reads = {
    ...library(progress),
    rules: [{ id: "inspect", when: "opened", reads: ["host.grade"], intent: progress }],
  };
  for (const source of [thief, reads]) {
    expect(() => compile("fragment", "desk", [host, fragment("child", source)])).toThrow(
      "undeclared local state host.grade",
    );
  }
});
