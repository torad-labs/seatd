/*
 * How `agy` says that it could not go on, as when its quota is spent: as text of the turn, which it then ends like
 * any other. No reply of a model begins with an empty line and this sign, and is that one line.
 */
const AGY_NOTICE = /^\n⚠ [^\n]+\n$/u;

function isAgyNotice(text: string): boolean {
  return AGY_NOTICE.test(text);
}

export { isAgyNotice };
