/*
 * What a text field of an owner record names (`acp-carried-records.policy.ts`): the one rule for every such field.
 * Empty or blank text is not a value: it is the same as no other text, another blank included, and a folder whose
 * owner record gives a field so is never swept.
 */

/** What a field of an owner record names: its text, or nothing when it says none or says it in empty or blank text. */
function namedBy(text: string | undefined): string | undefined {
  if (text === undefined || text.trim().length === 0) {
    return undefined;
  }
  return text;
}

export { namedBy };
