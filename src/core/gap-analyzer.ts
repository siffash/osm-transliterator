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
  hasLatinLetter,
  resolveLanguageVariant,
  type SerbianVariant,
} from "./name-variants";
import { normalizeText, readNameTags } from "./normalize";

export type OsmType = "N" | "W" | "R";

export type Feature = { osmType: OsmType; osmId: number; tags: Record<string, string> };

export type PipelineOptions = { targetLangs?: readonly Language[] };

export type Fill = {
  osmType: OsmType;
  osmId: number;
  fromLanguage: Language;
  toLanguage: Language;
  text: string;
  key: string;
};

export type DirectWrite = {
  osmType: OsmType;
  osmId: number;
  key: string;
  value: string;
  countsFor: Language;
};

export type GapAnalysis = { fills: Fill[]; directWrites: DirectWrite[] };

const SERBIAN_MARKER = "name:sr-Latn:x-translit";

const scriptOf = (language: Language): Script => languages[language].script;

const markerKey = (language: Language): string => `name:${language}:x-translit`;

const hasMarker = (feature: Feature, language: Language): boolean =>
  readNameTags(feature).has(markerKey(language));

const isPresent = (feature: Feature, language: Language): boolean =>
  resolveLanguageVariant(feature, language) !== undefined || hasMarker(feature, language);

const targetKey = (language: Language): string =>
  language === "sr" ? SERBIAN_MARKER : markerKey(language);

class Planner {
  readonly fills: Fill[] = [];
  readonly directWrites: DirectWrite[] = [];
  private readonly targets?: ReadonlySet<string>;

  constructor(
    private readonly feature: Feature,
    options: PipelineOptions,
  ) {
    this.targets = options.targetLangs ? new Set(options.targetLangs) : undefined;
  }

  isTarget(language: Language): boolean {
    return this.targets === undefined || this.targets.has(language);
  }

  addFill(to: Language, from: SourceLanguage): void {
    const { osmType, osmId } = this.feature;
    this.fills.push({
      osmType,
      osmId,
      fromLanguage: from.language,
      toLanguage: to,
      text: from.text,
      key: targetKey(to),
    });
  }

  addCopyBack(language: Language, text: string): void {
    const { osmType, osmId } = this.feature;
    this.directWrites.push({
      osmType,
      osmId,
      key: targetKey(language),
      value: normalizeText(text),
      countsFor: language,
    });
  }
}

const buildScriptSourceMap = (
  feature: Feature,
  primary: SourceLanguage,
): Map<Script, SourceLanguage> => {
  const map = new Map<Script, SourceLanguage>([[scriptOf(primary.language), primary]]);
  for (const language of SUPPORTED_LANGUAGES) {
    const script = scriptOf(language);
    if (script === "Latn" || map.has(script)) continue;
    const text = resolveLanguageVariant(feature, language);
    if (text !== undefined) map.set(script, { language, text });
  }
  return map;
};

const planMissingTargets = (planner: Planner, feature: Feature, primary: SourceLanguage): void => {
  const map = buildScriptSourceMap(feature, primary);
  for (const target of SUPPORTED_LANGUAGES) {
    if (target === "sr" || target === primary.language || !planner.isTarget(target)) continue;
    if (isPresent(feature, target)) continue;
    const source = map.get(scriptOf(target)) ?? primary;
    planner.addFill(target, source);
  }
};

const planCopyBack = (planner: Planner, feature: Feature, primary: SourceLanguage): void => {
  const { language, text } = primary;
  if (language === "sr" || !planner.isTarget(language) || isPresent(feature, language)) return;
  planner.addCopyBack(language, text);
};

const serbianAlreadyDone = (feature: Feature): boolean =>
  resolveLanguageVariant(feature, "sr") !== undefined ||
  collectVariantCandidates(feature, "sr").some(({ value }) => hasLatinLetter(value)) ||
  readNameTags(feature).has(SERBIAN_MARKER);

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

const planSerbianFallback = (planner: Planner, primary: SourceLanguage | undefined): void => {
  if (primary === undefined) return;
  if (primary.language === "sr") planner.addCopyBack("sr", primary.text);
  else planner.addFill("sr", primary);
};

const planSerbian = (
  planner: Planner,
  feature: Feature,
  primary: SourceLanguage | undefined,
  chainDefaultLanguage: string | undefined,
): void => {
  if (!planner.isTarget("sr") || serbianAlreadyDone(feature)) return;
  const variant = findSerbianValue(feature, chainDefaultLanguage);
  if (variant) planner.addCopyBack("sr", variant.latin);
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
    planMissingTargets(planner, feature, primary);
  }
  planSerbian(planner, feature, primary, chainDefaultLanguage);
  return { fills: planner.fills, directWrites: planner.directWrites };
};
