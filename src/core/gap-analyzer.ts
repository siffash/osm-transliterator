import { type Language, languages, type Script } from "transliterate-any-to-any";
import {
  cleanRegionLanguages,
  findRegionDefaultLanguage,
  type SourceLanguage,
  SUPPORTED_LANGUAGES,
  takesBareNameAsSerbian,
} from "./language-resolver";
import {
  collectVariantCandidates,
  findSerbianVariant,
  hasCyrillicLetter,
  hasLatinLetter,
  resolveLanguageVariant,
  type SerbianVariant,
} from "./name-variants";
import { normalizeText, readNameTags } from "./normalize";

export type OsmType = "N" | "W" | "R";

export type Feature = { osmType: OsmType; osmId: number; tags: Record<string, string> };

export type PipelineOptions = { prefixed: boolean; targetLangs?: string[] };

export type Fill = {
  osmType: OsmType;
  osmId: number;
  fromLanguage: string;
  toLanguage: string;
  text: string;
  key: string;
};

export type DirectWrite = {
  osmType: OsmType;
  osmId: number;
  key: string;
  value: string;
  guarded: boolean;
  countsFor: string | null;
};

export type GapAnalysis = { fills: Fill[]; directWrites: DirectWrite[] };

export const RESPELLING_LATIN_TARGETS: ReadonlySet<Language> = new Set<Language>([
  "az",
  "lt",
  "lv",
  "sq",
  "sr",
]);

const SERBIAN_PREFIXED_KEY = "name:sr-Latn:x-translit";
const SERBIAN_KEY = "name:sr";
const SERBIAN_BACKUP_KEY = "name:sr-Cyrl";

type Source = { language: Language; text: string };

const scriptOf = (language: Language): Script => languages[language].script;

const isLatinScript = (language: Language): boolean => scriptOf(language) === "Latn";

const markerKey = (language: Language): string => `name:${language}:x-translit`;

const hasMarker = (feature: Feature, language: Language): boolean =>
  readNameTags(feature).has(markerKey(language));

const isPresent = (feature: Feature, language: Language): boolean =>
  resolveLanguageVariant(feature, language) !== undefined || hasMarker(feature, language);

const targetKey = (language: Language, prefixed: boolean): string => {
  if (language === "sr") return prefixed ? SERBIAN_PREFIXED_KEY : SERBIAN_KEY;
  return prefixed ? markerKey(language) : `name:${language}`;
};

class Planner {
  readonly fills: Fill[] = [];
  readonly directWrites: DirectWrite[] = [];
  private readonly targets?: ReadonlySet<string>;

  constructor(
    private readonly feature: Feature,
    private readonly options: PipelineOptions,
  ) {
    this.targets = options.targetLangs ? new Set(options.targetLangs) : undefined;
  }

  isTarget(language: Language): boolean {
    return this.targets === undefined || this.targets.has(language);
  }

  addFill(to: Language, from: Source): void {
    const { osmType, osmId } = this.feature;
    this.fills.push({
      osmType,
      osmId,
      fromLanguage: from.language,
      toLanguage: to,
      text: from.text,
      key: targetKey(to, this.options.prefixed),
    });
  }

  addDirectWrite(key: string, value: string, guarded: boolean, countsFor: string | null): void {
    const { osmType, osmId } = this.feature;
    this.directWrites.push({
      osmType,
      osmId,
      key,
      value: normalizeText(value),
      guarded,
      countsFor,
    });
  }

  addOwnLanguageCopy(language: Language, text: string): void {
    this.addDirectWrite(targetKey(language, this.options.prefixed), text, true, language);
  }
}

export const buildScriptSourceMap = (
  feature: Feature,
  primary: SourceLanguage,
): Map<Script, Source> => {
  const map = new Map<Script, Source>([
    [scriptOf(primary.language), { language: primary.language, text: primary.text }],
  ]);
  for (const language of SUPPORTED_LANGUAGES) {
    const script = scriptOf(language);
    if (script === "Latn" || map.has(script)) continue;
    const text = resolveLanguageVariant(feature, language);
    if (text !== undefined) map.set(script, { language, text });
  }
  return map;
};

const isGuessedLatin = (primary: SourceLanguage): boolean =>
  primary.sourceKind === "detected" && isLatinScript(primary.language);

const planMissingTargets = (planner: Planner, feature: Feature, primary: SourceLanguage): void => {
  const map = buildScriptSourceMap(feature, primary);
  const guessedLatin = isGuessedLatin(primary);
  for (const target of SUPPORTED_LANGUAGES) {
    if (target === "sr" || target === primary.language || !planner.isTarget(target)) continue;
    if (isPresent(feature, target)) continue;
    if (guessedLatin && RESPELLING_LATIN_TARGETS.has(target)) continue;
    const source = map.get(scriptOf(target)) ?? primary;
    planner.addFill(target, source);
  }
};

const planCopyBack = (planner: Planner, feature: Feature, primary: SourceLanguage): void => {
  const language = primary.language;
  if (primary.sourceKind !== "regionBareName" || language === "sr") return;
  if (!planner.isTarget(language) || hasMarker(feature, language)) return;
  planner.addOwnLanguageCopy(language, primary.text);
};

const planAsIsCopy = (planner: Planner, feature: Feature, primary: SourceLanguage): void => {
  const language = primary.language;
  if (primary.sourceKind !== "detected" && primary.sourceKind !== "countryBareName") return;
  if (!isLatinScript(language) || RESPELLING_LATIN_TARGETS.has(language)) return;
  if (!planner.isTarget(language) || isPresent(feature, language)) return;
  planner.addOwnLanguageCopy(language, primary.text);
};

const serbianAlreadyDone = (feature: Feature): boolean =>
  resolveLanguageVariant(feature, "sr") !== undefined ||
  collectVariantCandidates(feature, "sr").some(({ value }) => hasLatinLetter(value)) ||
  readNameTags(feature).has(SERBIAN_PREFIXED_KEY);

const findSerbianValue = (
  feature: Feature,
  chainDefaultLanguage: string | undefined,
): SerbianVariant | undefined => {
  const name = readNameTags(feature).get("name");
  const raw = findRegionDefaultLanguage(feature, chainDefaultLanguage);
  const region = raw === undefined ? undefined : cleanRegionLanguages(raw);
  return takesBareNameAsSerbian(name, region)
    ? findSerbianVariant(feature, name)
    : findSerbianVariant(feature);
};

const nothingLost = (feature: Feature, variant: SerbianVariant): boolean => {
  const current = feature.tags[SERBIAN_KEY];
  const old = current === undefined ? undefined : normalizeText(current);
  if (old === undefined || !hasCyrillicLetter(old)) return true;
  const existingBackup = feature.tags[SERBIAN_BACKUP_KEY];
  const kept = existingBackup ?? variant.cyrillic;
  return kept !== undefined && normalizeText(kept) === old;
};

const writeSerbianValue = (
  planner: Planner,
  feature: Feature,
  variant: SerbianVariant,
  prefixed: boolean,
): void => {
  if (prefixed) {
    planner.addDirectWrite(SERBIAN_PREFIXED_KEY, variant.latin, true, "sr");
    return;
  }
  if (!nothingLost(feature, variant)) return;
  if (variant.cyrillic !== undefined) {
    planner.addDirectWrite(SERBIAN_BACKUP_KEY, variant.cyrillic, true, null);
  }
  planner.addDirectWrite(SERBIAN_KEY, variant.latin, false, "sr");
};

const planSerbianFallback = (planner: Planner, primary: SourceLanguage | undefined): void => {
  if (primary === undefined || primary.language === "sr" || isGuessedLatin(primary)) return;
  planner.addFill("sr", primary);
};

const planSerbian = (
  planner: Planner,
  feature: Feature,
  primary: SourceLanguage | undefined,
  chainDefaultLanguage: string | undefined,
  prefixed: boolean,
): void => {
  if (!planner.isTarget("sr") || serbianAlreadyDone(feature)) return;
  const variant = findSerbianValue(feature, chainDefaultLanguage);
  if (variant) writeSerbianValue(planner, feature, variant, prefixed);
  else planSerbianFallback(planner, primary);
};

export const analyzeGaps = (
  feature: Feature,
  primary: SourceLanguage | undefined,
  chainDefaultLanguage: string | undefined,
  options: PipelineOptions,
): GapAnalysis => {
  const planner = new Planner(feature, options);
  if (primary) {
    planCopyBack(planner, feature, primary);
    planAsIsCopy(planner, feature, primary);
    planMissingTargets(planner, feature, primary);
  }
  planSerbian(planner, feature, primary, chainDefaultLanguage, options.prefixed);
  return { fills: planner.fills, directWrites: planner.directWrites };
};
