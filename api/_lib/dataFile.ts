import JSON5 from 'json5';

/**
 * Read the object or array literal out of a stored data file (src/data/*.ts).
 *
 * The files are TypeScript, so the literal has single quotes, bare keys and
 * trailing commas: not JSON, but exactly what JSON5 reads. It is parsed as data.
 * It used to be passed to eval(), which would have run anything that found its
 * way into one of these files as code on the server.
 */
export function parseDataLiteral<T>(source: string): T {
  return JSON5.parse(source) as T;
}
