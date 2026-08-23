/**
 * Resolves the `@/…` path alias for the verification scripts, so they can import the
 * real application modules rather than a copy. Mirrors the `paths` entry in tsconfig.
 */
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs";

const srcRoot = path.resolve(import.meta.dirname, "..", "src");

/** Node's ESM resolver needs an explicit extension; TypeScript source omits it. */
function withExtension(target) {
  if (path.extname(target)) return target;
  if (fs.existsSync(`${target}.ts`)) return `${target}.ts`;
  if (fs.existsSync(`${target}.tsx`)) return `${target}.tsx`;
  if (fs.existsSync(path.join(target, "index.ts"))) return path.join(target, "index.ts");
  return target;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = withExtension(path.join(srcRoot, specifier.slice(2)));
      return nextResolve(pathToFileURL(target).href, context);
    }

    // extensionless relative imports inside the source tree
    if (specifier.startsWith(".") && !path.extname(specifier) && context.parentURL) {
      const parentDir = path.dirname(new URL(context.parentURL).pathname);
      const resolved = withExtension(
        path.resolve(decodeURIComponent(parentDir.replace(/^\/([A-Za-z]:)/, "$1")), specifier),
      );
      if (fs.existsSync(resolved)) return nextResolve(pathToFileURL(resolved).href, context);
    }

    return nextResolve(specifier, context);
  },
});
