/** A missing required field is a local contract failure. Never manufacture its value. */
function required<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) {
    throw new Error("Missing required operation value");
  }
  return value;
}

export { required };
