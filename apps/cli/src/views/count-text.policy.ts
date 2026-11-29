/** A count and what it counts, as a person reads it: `1 seat`, `0 seats`, `3 windows`. */
export function countText(count: number, noun: string): string {
  if (count === 1) {
    return `${count} ${noun}`;
  }
  return `${count} ${noun}s`;
}
