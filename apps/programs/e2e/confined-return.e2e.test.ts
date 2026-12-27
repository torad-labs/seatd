import { expect, test } from "bun:test";
import { ECHO } from "../src/run/_guest.ts";
import { fixture, KEY, plan, publication, ROLE, send } from "./_attachment.ts";
import { TIMEOUT_MS, writer } from "./_batch.ts";
import { submission } from "./_confined.ts";

test(
  "only the host retrieves a retired transform through its returned parent port",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { root, home } = daemon.place;
    const subject = "a proof is still required";
    const child = submission(ECHO, subject);
    const objective = publication(home, child.objective);
    const read = { action: "links" };
    const digest = Bun.CryptoHasher.hash("sha256", subject, "hex");
    let before: unknown;
    {
      using _writer = writer(root);
      const run = { action: "run", subject, plan: plan("edition", objective), objective };
      expect(await send(daemon, run)).toMatchObject({ ok: true });
      expect(await send(daemon, { action: "attach", ...KEY, revision: 0, child: child.plan })).toMatchObject({
        ok: true,
      });
      expect(await send(daemon, read)).not.toHaveProperty("reply.0.artifact");
      expect(await send(daemon, { action: "trigger", ...KEY, epoch: 1 })).toMatchObject({
        ok: true,
        reply: { state: "returned" },
      });
      before = await send(daemon, read);
      expect(before).toMatchObject({ ok: true, reply: [{ artifact: { content: subject, digest } }] });
      expect(await send(daemon, { action: "show" })).toMatchObject({
        reply: { cut: { disposition: "failure" } },
      });
    }
    using _reopened = writer(root);
    expect(await send(daemon, read)).toEqual(before);
    expect(await send(daemon, { ...read, role: ROLE })).toMatchObject({ ok: false });
  },
  TIMEOUT_MS,
);
