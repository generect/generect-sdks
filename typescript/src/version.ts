/** The published version of this package.
 *
 * Kept here rather than read from package.json at runtime: the bundle has to
 * work in edge runtimes with no filesystem. The "version" test in
 * `tests/client.test.ts` fails if it ever disagrees with package.json, which is
 * what stopped the User-Agent from claiming 0.1.1 forever.
 */
export const VERSION = "0.2.0";

/** What we call ourselves to the API — see `X-Generect-Client`. */
export const CLIENT_ID = `generect-js/${VERSION}`;
