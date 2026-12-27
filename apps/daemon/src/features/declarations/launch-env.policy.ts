import { storableLaunchEnv } from "#kernel/seatd-authority-env.ts";

/**
 * A later launch changes only the variables it supplies, preserving the seat's configured head. What is stored and
 * what is supplied both lose seatd's authority (`storableLaunchEnv`), as the declaration store stores every row, so
 * the row a start launches from is the one the store keeps.
 */
export function mergeLaunchEnv(
  stored: Readonly<Record<string, string>> | undefined,
  supplied: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (supplied === undefined) {
    return storableLaunchEnv(stored);
  }
  return storableLaunchEnv({ ...stored, ...supplied });
}
