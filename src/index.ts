import { type Language, transliterate } from "transliterate-any-to-any";
import { createBoundaryLocator, type LocatorClient } from "./adapter/boundaries";
import { type BoundaryChainItem, findChainDefaultLanguage } from "./core/boundary-index";
import {
  analyzeGaps,
  type DirectWrite,
  type Feature,
  type Fill,
  type OsmType,
  type PipelineOptions,
} from "./core/gap-analyzer";
import {
  isSupportedLanguage,
  resolveSourceLanguage,
  SUPPORTED_LANGUAGES,
} from "./core/language-resolver";
import { createTransliterationEngine } from "./core/transliteration-engine";

export type {
  BoundaryChainItem,
  DirectWrite,
  Feature,
  Fill,
  Language,
  LocatorClient,
  OsmType,
  PipelineOptions,
};

export { SUPPORTED_LANGUAGES };

export type FeatureLocation = { chain: BoundaryChainItem[]; countryCode?: string };

export type PipelineResult = {
  fills: Fill[];
  directWrites: DirectWrite[];
  noPrimarySource: boolean;
};

const checkTargetLangs = ({ targetLangs }: PipelineOptions): void => {
  if (targetLangs === undefined) return;
  if (!Array.isArray(targetLangs)) {
    throw new TypeError('targetLangs must be an array of language codes, e.g. ["fr", "de"]');
  }
  const unsupported = [...new Set(targetLangs.filter(code => !isSupportedLanguage(code)))];
  if (unsupported.length === 0) return;
  throw new RangeError(
    `targetLangs contains unsupported language code(s): ${unsupported.map(code => JSON.stringify(code)).join(", ")}. ` +
      `Supported codes: ${[...SUPPORTED_LANGUAGES].sort().join(",")}`,
  );
};

export const planFeature = (
  feature: Feature,
  location: FeatureLocation,
  options: PipelineOptions = {},
): PipelineResult => {
  checkTargetLangs(options);
  const chainDefaultLanguage = findChainDefaultLanguage(location.chain);
  const primary = resolveSourceLanguage(feature, chainDefaultLanguage, location.countryCode);
  const { fills, directWrites } = analyzeGaps(feature, primary, chainDefaultLanguage, options);
  return { fills, directWrites, noPrimarySource: primary === undefined };
};

export type SkippedNames = {
  validation: number;
  emptyResult: number;
  transliterationError: number;
};

export type LocatedFeature = { feature: Feature; location: FeatureLocation };

export type FeatureNames = {
  tags: Record<string, string>;
  added: Record<string, string>;
  noPrimarySource: boolean;
};

export type FeaturesTransliteration = {
  features: FeatureNames[];
  skipped: SkippedNames;
  warnings: string[];
};

export type FeatureTransliteration = FeatureNames & { skipped: SkippedNames; warnings: string[] };

const featureId = ({ osmType, osmId }: { osmType: OsmType; osmId: number }): string =>
  `${osmType}${osmId}`;

export const transliterateFeatures = async (
  items: readonly LocatedFeature[],
  options: PipelineOptions = {},
): Promise<FeaturesTransliteration> => {
  checkTargetLangs(options);
  const indexes = new Map<string, number>();
  items.forEach(({ feature }, index) => {
    const id = featureId(feature);
    if (indexes.has(id)) throw new RangeError(`The list has ${id} more than once`);
    indexes.set(id, index);
  });
  const added = items.map((): Record<string, string> => ({}));
  const warnings: string[] = [];
  const engine = createTransliterationEngine({
    transliterate: (texts, transliterateOptions) => transliterate(texts, transliterateOptions),
    write: async ({ entries }) => {
      const written: Record<string, number> = {};
      for (const entry of entries) {
        const index = indexes.get(featureId(entry));
        if (index === undefined) continue;
        const own = items[index].feature.tags;
        for (const [key, value] of Object.entries(entry.tags)) {
          if (Object.hasOwn(own, key) || Object.hasOwn(added[index], key)) continue;
          added[index][key] = value;
          written[key] = (written[key] ?? 0) + 1;
        }
      }
      return written;
    },
    warn: line => warnings.push(line),
  });
  const plans = items.map(({ feature, location }) => planFeature(feature, location, options));
  for (const plan of plans) engine.addFeature(plan);
  const { validation, emptyResult, transliterationError } = await engine.flush();
  return {
    features: items.map(({ feature }, index) => ({
      tags: { ...feature.tags, ...added[index] },
      added: added[index],
      noPrimarySource: plans[index].noPrimarySource,
    })),
    skipped: { validation, emptyResult, transliterationError },
    warnings,
  };
};

export const transliterateFeature = async (
  feature: Feature,
  location: FeatureLocation,
  options: PipelineOptions = {},
): Promise<FeatureTransliteration> => {
  const { features, skipped, warnings } = await transliterateFeatures(
    [{ feature, location }],
    options,
  );
  return { ...features[0], skipped, warnings };
};

export type LocatorOptions = { client: LocatorClient };

export type Locate = (lat: number, lon: number) => Promise<FeatureLocation>;

export const createLocator = ({ client }: LocatorOptions): Locate => {
  const locator = createBoundaryLocator(client);
  return async (lat, lon) => {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      throw new RangeError(`lat and lon must be finite numbers, got ${lat} and ${lon}`);
    }
    const [found] = await locator.locate([{ lat, lon }]);
    return found.location;
  };
};
