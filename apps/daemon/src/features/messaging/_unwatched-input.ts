/** The input watch of a test that says itself when a seat can take input. */
function unwatchedInput(): () => void {
  return (): void => undefined;
}

export { unwatchedInput };
