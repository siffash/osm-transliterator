import { readFileSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";

const NAME_NEUTRAL_PACKAGES = new Set(["pg", "pg-connection-string", "pgpass"]);

const DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

const findManifest = (specifier: string, base: string): string | undefined => {
  try {
    return findPackageJSON(specifier, base);
  } catch {
    return undefined;
  }
};

export const readInstalledPackages = (from: string = import.meta.url): string[] => {
  const root = findManifest(from, from);
  if (root === undefined) throw new Error(`No package.json found for ${from}`);
  const visited = new Set<string>();
  const packages = new Set<string>();
  const visit = (manifestPath: string): void => {
    const path = realpathSync(manifestPath);
    if (visited.has(path)) return;
    visited.add(path);
    const manifest: unknown = JSON.parse(readFileSync(path, "utf8"));
    const fields = (manifest ?? {}) as Record<string, unknown>;
    packages.add(`${String(fields.name)}@${String(fields.version)}`);
    const names = new Set(
      DEPENDENCY_FIELDS.flatMap(field => {
        const listed = fields[field];
        return typeof listed === "object" && listed !== null ? Object.keys(listed) : [];
      }),
    );
    for (const dependency of names) {
      if (NAME_NEUTRAL_PACKAGES.has(dependency)) continue;
      const found = findManifest(dependency, pathToFileURL(path).href);
      if (found !== undefined) visit(found);
    }
  };
  visit(root);
  return [...packages].sort();
};
