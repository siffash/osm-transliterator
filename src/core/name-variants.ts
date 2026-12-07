import SerbianTransliteration from "@baxvis/serbian-transliteration";
import { type Language, validateLanguage } from "transliterate-any-to-any";
import {
  normalizeForComparison,
  normalizeText,
  readNameTags,
  type TaggedFeature,
} from "./normalize";

export const isCyrillicScript = (text: string): boolean =>
  /\p{L}/u.test(text) && !/(?!\p{Script=Cyrillic})\p{L}/u.test(text);

export const hasLatinLetter = (text: string): boolean => /(?=\p{L})\p{Script=Latin}/u.test(text);

export const hasCyrillicLetter = (text: string): boolean =>
  /(?=\p{L})\p{Script=Cyrillic}/u.test(text);

export type VariantCandidate = { key: string; value: string };

const PREFIX = "name:";

export const collectVariantCandidates = (
  feature: TaggedFeature,
  baseLangCode: string,
): VariantCandidate[] => {
  const pattern = new RegExp(`^name:${baseLangCode}(?:[-_][^:]*)?$`, "i");
  return [...readNameTags(feature)]
    .filter(([key]) => pattern.test(key))
    .map(([key, value]) => ({ key, value }));
};

export const compareKeys = (a: VariantCandidate, b: VariantCandidate): number =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

const narrow = <T>(items: T[], keep: (item: T) => boolean): T[] => {
  const kept = items.filter(keep);
  return kept.length > 0 ? kept : items;
};

const tieBreak = <T extends VariantCandidate>(
  feature: TaggedFeature,
  baseLangCode: string,
  candidates: T[],
): T | undefined => {
  const base = baseLangCode.toLowerCase();
  const name = readNameTags(feature).get("name");
  const steps: ((candidate: T) => boolean)[] = [
    ({ key }) => key.length === PREFIX.length + base.length,
    ({ value }) =>
      name !== undefined && normalizeForComparison(value) === normalizeForComparison(name),
    ({ key }) => key.slice(PREFIX.length, PREFIX.length + base.length) === base,
  ];
  let remaining = candidates;
  for (const step of steps) {
    if (remaining.length <= 1) break;
    remaining = narrow(remaining, step);
  }
  return [...remaining].sort(compareKeys)[0];
};

export const resolveLanguageVariant = (
  feature: TaggedFeature,
  baseLangCode: Language,
): string | undefined => {
  const valid = collectVariantCandidates(feature, baseLangCode).filter(({ value }) =>
    validateLanguage(baseLangCode, value),
  );
  return tieBreak(feature, baseLangCode, valid)?.value;
};

export type SerbianVariant = { latin: string; cyrillic?: string };

const convertSerbian = (cyrillic: string): string | undefined => {
  if (!isCyrillicScript(cyrillic)) return undefined;
  const latin = normalizeText(SerbianTransliteration.toLatin(cyrillic));
  return validateLanguage("sr", latin) ? latin : undefined;
};

export const findSerbianVariant = (
  feature: TaggedFeature,
  extraCandidate?: string,
): SerbianVariant | undefined => {
  const converted = collectVariantCandidates(feature, "sr").flatMap(candidate => {
    const latin = convertSerbian(candidate.value);
    return latin === undefined ? [] : [{ ...candidate, latin }];
  });
  const winner = tieBreak(feature, "sr", converted);
  if (winner) return { latin: winner.latin, cyrillic: winner.value };

  if (extraCandidate === undefined) return undefined;
  const extra = normalizeText(extraCandidate);
  if (validateLanguage("sr", extra)) return { latin: extra };
  const latin = convertSerbian(extra);
  return latin === undefined ? undefined : { latin, cyrillic: extra };
};
