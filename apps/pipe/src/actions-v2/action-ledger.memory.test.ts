import { ledgerContract } from "./action-ledger.contract.ts";
import type { Ledger } from "./action-ledger.machine.ts";
import { memoryJournal } from "./action-ledger.memory.ts";

ledgerContract(() => {
  const journal = memoryJournal<Ledger>();
  return {
    open: () => journal,
    [Symbol.dispose](): void {
      /* No external resources. */
    },
  };
});
