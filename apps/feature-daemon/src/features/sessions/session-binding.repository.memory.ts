import type { SeatName } from "#kernel/seat-name.ts";
import type { SessionBinding, SessionBindingRepository } from "./session-binding.repository.ts";

export function createSessionBindingRepositoryMemory(): SessionBindingRepository {
  const bindings = new Map<SeatName, SessionBinding>();
  return {
    get: (seat: SeatName): SessionBinding | undefined => bindings.get(seat),
    put: (binding: SessionBinding): void => {
      bindings.set(binding.seat, binding);
    },
    remove: (seat: SeatName): void => {
      bindings.delete(seat);
    },
    transaction: (change: () => void): void => {
      const before = new Map(bindings);
      try {
        change();
      } catch (error) {
        bindings.clear();
        for (const [seat, binding] of before) {
          bindings.set(seat, binding);
        }
        throw error;
      }
    },
  };
}
