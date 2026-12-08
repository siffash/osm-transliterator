import { isSupportedLanguage } from "./language-resolver";

export type TagList = [string, string][];

export type NameMerge =
  | { kind: "unchanged" }
  | { kind: "changed"; tags: TagList; added: number; plain: number }
  | { kind: "mismatch"; reason: string };

const SERBIAN_LATIN_MARKER = "name:sr-Latn:x-translit";

const MARKER_PATTERN = /^name:([^:]+):x-translit$/;

export const plainKey = (key: string): string | undefined => {
  if (key === SERBIAN_LATIN_MARKER) return "name:sr-Latn";
  const language = MARKER_PATTERN.exec(key)?.[1];
  if (language === undefined || language === "sr" || !isSupportedLanguage(language)) {
    return undefined;
  }
  return `name:${language}`;
};

const isMarker = (key: string): boolean => plainKey(key) !== undefined;

const quote = (value: string): string => JSON.stringify(value);

const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const mergeNames = (
  fileTags: TagList,
  featureTags: Readonly<Record<string, string>>,
): NameMerge => {
  const inFile = new Set<string>();
  const tags: TagList = [];
  for (const [key, value] of fileTags) {
    inFile.add(key);
    if (!Object.hasOwn(featureTags, key)) {
      return {
        kind: "mismatch",
        reason: `the file has ${key}=${quote(value)}, but features has no ${key}`,
      };
    }
    const featureValue = featureTags[key];
    if (featureValue !== value) {
      return {
        kind: "mismatch",
        reason: `${key} is ${quote(value)} in the file but ${quote(featureValue)} in features`,
      };
    }
    tags.push([key, value]);
  }
  const additions: TagList = [];
  for (const [key, value] of Object.entries(featureTags)) {
    if (inFile.has(key)) continue;
    if (!isMarker(key)) {
      return {
        kind: "mismatch",
        reason: `features has ${key}=${quote(value)}, which the file does not have`,
      };
    }
    additions.push([key, value]);
  }
  const present = new Set([...inFile, ...additions.map(([key]) => key)]);
  const promoted: TagList = [];
  for (const [key, value] of [...tags, ...additions]) {
    const plain = plainKey(key);
    if (plain === undefined || present.has(plain)) continue;
    present.add(plain);
    promoted.push([plain, value]);
  }
  if (additions.length === 0 && promoted.length === 0) {
    return { kind: "unchanged" };
  }
  const added = [...additions, ...promoted].sort(([a], [b]) => compareKeys(a, b));
  return {
    kind: "changed",
    tags: [...tags, ...added],
    added: additions.length,
    plain: promoted.length,
  };
};
