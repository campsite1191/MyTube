/**
 * Resolves the runtime module that owns a test file. Tests may be split by
 * concern (`foo-bar.test.ts` belongs to `foo.ts`) as long as the prefix is a
 * real module; unrelated names such as `foobar.test.ts` do not match `foo`.
 */
export function findOwningModule(testBaseName: string, moduleBaseNames: readonly string[]): string | null {
  const modulesByLength = [...moduleBaseNames].sort((a, b) => b.length - a.length);
  return modulesByLength.find((name) => testBaseName === name || testBaseName.startsWith(`${name}-`)) ?? null;
}
