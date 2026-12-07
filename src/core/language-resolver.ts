import { detectLanguage, type Language, validateLanguage } from "transliterate-any-to-any";
import { lookupCountryLanguage } from "./country-languages";
import {
  collectVariantCandidates,
  compareKeys,
  findSerbianVariant,
  isCyrillicScript,
  resolveLanguageVariant,
  type SerbianVariant,
} from "./name-variants";
import { normalizeForComparison, readNameTags, type TaggedFeature } from "./normalize";

export const SUPPORTED_LANGUAGES: readonly Language[] = [
  "fi",
  "ka",
  "tr",
  "az",
  "sr",
  "hr",
  "bs",
  "mk",
  "id",
  "ms",
  "sq",
  "hy",
  "es",
  "it",
  "cs",
  "sk",
  "lv",
  "lt",
  "et",
  "ro",
  "bg",
  "kk",
  "tg",
  "hu",
  "pl",
  "sl",
  "vi",
  "ko",
  "hi",
  "mt",
  "ca",
  "pt",
  "de",
  "nl",
  "uk",
  "ru",
  "el",
  "sv",
  "no",
  "lb",
  "is",
  "bn",
  "da",
  "fr",
  "en",
  "th",
  "ur",
  "fa",
  "ar",
  "he",
  "zh",
  "ja",
];

const SUPPORTED_SET: ReadonlySet<string> = new Set(SUPPORTED_LANGUAGES);

export const isSupportedLanguage = (code: string): code is Language => SUPPORTED_SET.has(code);

export type SourceLanguage = { language: Language; text: string };

export type RegionLanguages = {
  codes: string[];
  primary?: Language;
  singleLanguage: boolean;
};

const isBlank = (value: string | undefined): boolean => value === undefined || value.trim() === "";

export const findRegionDefaultLanguage = (
  feature: TaggedFeature,
  chainDefaultLanguage: string | undefined,
): string | undefined => {
  const own = feature.tags.default_language;
  if (feature.tags.boundary === "administrative" && !isBlank(own)) return own;
  return isBlank(chainDefaultLanguage) ? undefined : chainDefaultLanguage;
};

export const cleanRegionLanguages = (rawDefaultLanguage: string): RegionLanguages => {
  const codes = rawDefaultLanguage
    .split(";")
    .map(item => item.trim().toLowerCase().split(/[-_]/)[0])
    .filter(code => code !== "");
  return {
    codes,
    primary: codes.find(isSupportedLanguage),
    singleLanguage: new Set(codes).size === 1,
  };
};

export const takesBareNameAsSerbian = (
  name: string | undefined,
  region: RegionLanguages | undefined,
): boolean =>
  name !== undefined &&
  name !== "" &&
  region !== undefined &&
  region.codes.includes("sr") &&
  (region.singleLanguage || isCyrillicScript(name));

const source = (language: Language, text: string): SourceLanguage => ({ language, text });

const fromTag = (feature: TaggedFeature, language: Language): SourceLanguage | undefined => {
  const value = resolveLanguageVariant(feature, language);
  return value === undefined ? undefined : source(language, value);
};

const fromSerbianVariant = (variant: SerbianVariant | undefined): SourceLanguage | undefined =>
  variant ? source("sr", variant.latin) : undefined;

const tryLanguage = (
  feature: TaggedFeature,
  language: Language,
  name: string | undefined,
  bareAttempt: boolean,
): SourceLanguage | undefined => {
  const tagged = fromTag(feature, language);
  if (tagged) return tagged;
  if (language === "sr") {
    return fromSerbianVariant(
      bareAttempt ? findSerbianVariant(feature, name) : findSerbianVariant(feature),
    );
  }
  if (bareAttempt && name !== undefined && validateLanguage(language, name)) {
    return source(language, name);
  }
  return undefined;
};

const tryRegion = (
  feature: TaggedFeature,
  name: string | undefined,
  region: RegionLanguages,
  primary: Language,
): SourceLanguage | undefined => {
  const nameAsSerbian = takesBareNameAsSerbian(name, region);
  const bareAttempt = region.singleLanguage || (primary === "sr" && nameAsSerbian);
  const found = tryLanguage(feature, primary, name, bareAttempt);
  if (found || primary === "sr" || !nameAsSerbian) return found;
  return fromTag(feature, "sr") ?? fromSerbianVariant(findSerbianVariant(feature, name));
};

const tryTier1 = (
  feature: TaggedFeature,
  name: string | undefined,
  rawDefaultLanguage: string | undefined,
  countryCode: string | undefined,
): SourceLanguage | undefined => {
  const region =
    rawDefaultLanguage === undefined ? undefined : cleanRegionLanguages(rawDefaultLanguage);
  if (region?.primary) return tryRegion(feature, name, region, region.primary);

  const countryLanguage = lookupCountryLanguage(countryCode);
  if (countryLanguage === undefined) return undefined;
  return tryLanguage(feature, countryLanguage, name, region === undefined);
};

const LANGUAGE_TAG = /^name:([^:\-_]+)(?:[-_][^:]*)?$/i;

const taggedLanguages = (feature: TaggedFeature): Language[] => {
  const codes = new Set<Language>();
  for (const key of readNameTags(feature).keys()) {
    const code = LANGUAGE_TAG.exec(key)?.[1].toLowerCase();
    if (code !== undefined && isSupportedLanguage(code)) codes.add(code);
  }
  return [...codes];
};

const matchTag = (
  feature: TaggedFeature,
  name: string,
  language: Language,
): SourceLanguage | undefined => {
  const target = normalizeForComparison(name);
  const isName = (value: string | undefined): value is string =>
    value !== undefined && normalizeForComparison(value) === target;
  const resolved = resolveLanguageVariant(feature, language);
  const variant = language === "sr" ? findSerbianVariant(feature) : undefined;
  if (isName(resolved)) return source(language, resolved);
  return variant && isName(variant.cyrillic)
    ? source(language, resolved ?? variant.latin)
    : undefined;
};

const tryTier2 = (feature: TaggedFeature, name: string): SourceLanguage | undefined => {
  const matches = taggedLanguages(feature).flatMap(language => {
    const match = matchTag(feature, name, language);
    return match ? [match] : [];
  });
  return matches.length === 1 ? matches[0] : undefined;
};

const detectedSource = (text: string): SourceLanguage | undefined => {
  let detected: Language | undefined;
  try {
    detected = detectLanguage(text);
  } catch {
    return undefined;
  }
  return detected !== undefined && isSupportedLanguage(detected)
    ? source(detected, text)
    : undefined;
};

const tryTier4 = (feature: TaggedFeature): SourceLanguage | undefined => {
  for (const language of SUPPORTED_LANGUAGES) {
    const found =
      fromTag(feature, language) ??
      (language === "sr" ? fromSerbianVariant(findSerbianVariant(feature)) : undefined);
    if (found) return found;
  }
  return undefined;
};

const tryTier5 = (feature: TaggedFeature): SourceLanguage | undefined => {
  for (const language of SUPPORTED_LANGUAGES) {
    for (const { value } of collectVariantCandidates(feature, language).sort(compareKeys)) {
      const found = detectedSource(value);
      if (found) return found;
    }
  }
  return undefined;
};

export const resolveSourceLanguage = (
  feature: TaggedFeature,
  chainDefaultLanguage: string | undefined,
  countryCode: string | undefined,
): SourceLanguage | undefined => {
  const name = readNameTags(feature).get("name");
  const rawDefaultLanguage = findRegionDefaultLanguage(feature, chainDefaultLanguage);
  return (
    tryTier1(feature, name, rawDefaultLanguage, countryCode) ??
    (name === undefined ? undefined : (tryTier2(feature, name) ?? detectedSource(name))) ??
    tryTier4(feature) ??
    tryTier5(feature)
  );
};
