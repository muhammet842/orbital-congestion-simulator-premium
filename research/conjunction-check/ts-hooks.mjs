/**
 * Node module hook: lets this research script import the app's own
 * TypeScript files (src/**), which import each other as Vite allows: without
 * the ".ts" extension, and folders by their index.ts (src/types). When such
 * an import is not found, ".ts" and then "/index.ts" are tried. Node 22.18+
 * strips the TypeScript types itself. Like research/perf/ts-hooks.mjs, plus
 * the folder case, which the close-approach sweep's imports reach.
 */
const RETRY = new Set(['ERR_MODULE_NOT_FOUND', 'ERR_UNSUPPORTED_DIR_IMPORT']);

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if (!RETRY.has(err?.code) || !/^\.\.?\//.test(specifier) || specifier.endsWith('.ts')) throw err;
    try {
      return await nextResolve(`${specifier}.ts`, context);
    } catch {
      return nextResolve(`${specifier}/index.ts`, context);
    }
  }
}
