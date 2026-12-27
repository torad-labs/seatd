import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { on, program, reduce } from "@seatd/workflow/program";
import { type CheckObjective, compileProgram } from "@seatd/workflow/reactions";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { exchange } from "../src/control/socket.adapter.ts";
import type { Receipt } from "../src/run/reactions.policy.ts";
import { PEER } from "./_endpoint-peer.ts";

const LIMIT_MS = 30_000;
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));

function publication(cwd: string, ledger: string): CheckObjective {
  return {
    action: "typeset",
    timeoutMs: LIMIT_MS,
    contract: {
      scope: "press",
      proof: "draft.ready",
      limit: 1,
      effects: {
        typeset: { input: { title: "string" }, outcomes: { "draft.ready": { heading: "string" } } },
      },
    },
    duties: [{ id: "release", action: "publish", after: [] }],
    endpoint: {
      template: {
        id: "printer",
        workspace: "shared",
        cwd,
        argv: [process.execPath, PEER, ledger],
        adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, PEER] }),
      },
      catalog: { adapter: "printer", revision: "1" },
      actions: ["publish", "typeset"],
      cleanupMs: 5000,
    },
  };
}

const edition = program({
  name: "edition",
  initial: { title: "", heading: "" },
  reducers: [
    reduce({ id: "read", when: "program.started" }, { title: "subject" }),
    reduce({ id: "record", when: "draft.ready" }, { heading: "heading" }),
  ],
  rules: [
    on({ id: "compose", when: "program.started" }, ({ request }) => request("typeset", { title: "title" })),
    on({ id: "finish", when: "draft.ready" }, ({ stop }) => stop("success")),
  ],
});

test(
  "a managed program publishes its native draft once, including after restart and replay",
  async () => {
    const place = await plainPlace("private");
    const settings = {
      [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
      [SEATD_VARIABLE.allowUncapped.current]: "1",
    };
    let daemon = await bootPlainDaemon(place, settings);
    const { root, home } = place;
    const ledger = `${home}/publications`;
    const socket = `${root}/seatd.sock`;
    try {
      await Bun.write(ledger, "");
      const objective = publication(home, ledger);
      const plan = compileProgram(edition, objective);
      const credentials = { id: "morning", token: daemon.token };
      const start = { ...credentials, action: "run", plan, objective, subject: "Local news" };
      let original: Awaited<ReturnType<typeof exchange>>;
      {
        original = await exchange(socket, start);
        expect(original).toMatchObject({
          ok: true,
          reply: { cut: { phase: "closed", disposition: "success" } },
        });
        expect(original).not.toHaveProperty("reply.dispatch");
      }

      const log = await Bun.file(ledger).text();
      const receipts = log
        .trim()
        .split("\n")
        .map((line): Receipt => JSON.parse(line));
      expect(receipts).toMatchObject([
        { request: { run: "morning", action: "typeset" }, outcome: "draft.ready" },
        { request: { run: "morning", action: "publish" }, outcome: "check.passed" },
      ]);
      const [draft, publicationReceipt] = receipts;
      expect(draft?.request.operation).not.toBe(publicationReceipt?.request.operation);
      expect(draft?.request.binding).toEqual(publicationReceipt?.request.binding);
      const cut = {
        phase: "closed",
        disposition: "success",
        values: { heading: "LOCAL NEWS" },
        proof: draft?.application,
        proofs: [
          { id: "compose", receipt: draft },
          { id: "release", receipt: publicationReceipt },
        ],
      };
      await daemon.close();
      daemon = await bootPlainDaemon(place, settings);
      credentials.token = daemon.token;
      start.token = daemon.token;
      const replay = await exchange(socket, { ...credentials, action: "replay" });
      expect(replay).toMatchObject({ ok: true, reply: cut });
      expect(await exchange(socket, start)).toEqual(original);
      expect(await Bun.file(ledger).text()).toBe(log);
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);
