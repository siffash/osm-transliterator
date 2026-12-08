import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { readInstalledPackages } from "./installed-packages";

const versionOf = (manifestUrl: URL): string =>
  (JSON.parse(readFileSync(fileURLToPath(manifestUrl), "utf8")) as { version: string }).version;

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const writePackage = (
  directory: string,
  name: string,
  version: string,
  dependencies: Record<string, string> = {},
  more: Record<string, Record<string, string>> = {},
): void => {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({ name, version, dependencies, ...more }),
  );
  writeFileSync(join(directory, "index.js"), "");
};

describe("readInstalledPackages", () => {
  it("lists this package and the libraries it transliterates with, but not pg or what reads the connection settings", () => {
    const packages = readInstalledPackages();
    const ownVersion = versionOf(new URL("../../package.json", import.meta.url));
    const libraryVersion = versionOf(
      new URL("../../node_modules/transliterate-any-to-any/package.json", import.meta.url),
    );
    expect(packages).toContain(`osm-transliterator@${ownVersion}`);
    expect(packages).toContain(`transliterate-any-to-any@${libraryVersion}`);
    expect(packages.some(item => item.startsWith("aromanize@"))).toBe(true);
    expect(packages.some(item => item.startsWith("@baxvis/serbian-transliteration@"))).toBe(true);
    expect(packages.filter(item => /^(pg|pgpass|split2)(-|@)/.test(item))).toEqual([]);
    expect(packages).toEqual([...new Set(packages)].sort());
  });

  it("follows dependencies recursively, keeps every installed version, and survives cycles and missing ones", () => {
    const root = mkdtempSync(join(tmpdir(), "osmt-packages-"));
    directories.push(root);
    writePackage(root, "app", "1.0.0", { lib: "^2", util: "^3", pg: "^8", missing: "^1" });
    writePackage(join(root, "node_modules", "lib"), "lib", "2.0.0", { util: "^4" });
    writePackage(join(root, "node_modules", "util"), "util", "3.0.0");
    writePackage(join(root, "node_modules", "lib", "node_modules", "util"), "util", "4.0.0", {
      lib: "^2",
    });
    writePackage(join(root, "node_modules", "pg"), "pg", "8.0.0", { "pg-types": "^2" });
    writePackage(join(root, "node_modules", "pg-types"), "pg-types", "2.0.0");
    expect(readInstalledPackages(pathToFileURL(join(root, "index.js")).href)).toEqual([
      "app@1.0.0",
      "lib@2.0.0",
      "util@3.0.0",
      "util@4.0.0",
    ]);
  });

  it("follows installed optional and peer dependencies, but not dev dependencies", () => {
    const root = mkdtempSync(join(tmpdir(), "osmt-packages-"));
    directories.push(root);
    writePackage(
      root,
      "app",
      "1.0.0",
      {},
      {
        optionalDependencies: { native: "^1", absent: "^1" },
        peerDependencies: { peer: "^2" },
        devDependencies: { tool: "^3" },
      },
    );
    writePackage(join(root, "node_modules", "native"), "native", "1.0.0");
    writePackage(join(root, "node_modules", "peer"), "peer", "2.0.0");
    writePackage(join(root, "node_modules", "tool"), "tool", "3.0.0");
    expect(readInstalledPackages(pathToFileURL(join(root, "index.js")).href)).toEqual([
      "app@1.0.0",
      "native@1.0.0",
      "peer@2.0.0",
    ]);
  });
});
