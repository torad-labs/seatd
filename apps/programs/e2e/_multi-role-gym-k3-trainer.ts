import type { Receipt, Request } from "../src/run/reactions.policy.ts";

const APP_ID_LEN = 8;

async function runTrainerProcess(
  ledgerPath: string,
  appendLedger: (path: string, entry: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  let wave = 1;
  for await (const line of console) {
    const { id, request }: { readonly id: string; readonly request: Request } = JSON.parse(line);
    const isSeed = request.action.endsWith("seed");
    let outcome = "checkpoint.published";
    let revision = `w${wave + 1}`;
    if (isSeed) {
      outcome = "student.ready";
      revision = "w1";
    } else {
      wave += 1;
    }
    const ticketId = request.ticket?.id ?? "direct";
    const receipt: Receipt = {
      request,
      application: `trn-${revision}-${crypto.randomUUID().slice(0, APP_ID_LEN)}`,
      outcome,
      fields: { revision, ticketId },
      ...(request.ticket && { served: request.ticket.revision }),
    };
    await appendLedger(ledgerPath, { action: request.action, outcome, revision, ticketId });
    await Bun.stdout.write(`${JSON.stringify({ id, receipt })}\n`);
  }
}

export { runTrainerProcess };
