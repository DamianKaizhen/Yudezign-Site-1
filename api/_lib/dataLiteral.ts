// The two Unicode line separators: valid inside JSON strings, but JavaScript
// source treated them as line breaks until ES2019. Built from their code points
// so this file itself contains none.
const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);

/**
 * Write a value into a generated data file as a string literal.
 *
 * A quote or backslash that slipped through unescaped would break the file, or
 * (when these files were still read back by running them) run as code. JSON.stringify
 * escapes quotes, backslashes and line breaks; the two extra replacements cover
 * the line separators JSON leaves alone.
 */
export function lit(value: unknown): string {
  return JSON.stringify(String(value ?? ''))
    .split(LINE_SEPARATOR)
    .join('\\u2028')
    .split(PARAGRAPH_SEPARATOR)
    .join('\\u2029');
}
