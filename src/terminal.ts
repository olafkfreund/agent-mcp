/** A character as a visible escape; the caller's pattern decides which ones a terminal or form must not get raw. */
export function escapeChar(char: string): string {
  const code = char.codePointAt(0)!;
  return code > 0xffff ? `\\u{${code.toString(16)}}` : "\\u" + code.toString(16).padStart(4, "0");
}
