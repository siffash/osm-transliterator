import { type BoundaryChainItem, findChainDefaultLanguage } from "./core/boundary-index";
import {
  analyzeGaps,
  type DirectWrite,
  type Feature,
  type Fill,
  type PipelineOptions,
} from "./core/gap-analyzer";
import { resolveSourceLanguage } from "./core/language-resolver";

export type { BoundaryChainItem, DirectWrite, Feature, Fill, PipelineOptions };

export type FeatureLocation = { chain: BoundaryChainItem[]; countryCode?: string };

export type PipelineResult = {
  fills: Fill[];
  directWrites: DirectWrite[];
  noPrimarySource: boolean;
};

export const planFeature = (
  feature: Feature,
  location: FeatureLocation,
  options: PipelineOptions,
): PipelineResult => {
  const chainDefaultLanguage = findChainDefaultLanguage(location.chain);
  const primary = resolveSourceLanguage(feature, chainDefaultLanguage, location.countryCode);
  const { fills, directWrites } = analyzeGaps(feature, primary, chainDefaultLanguage, options);
  return { fills, directWrites, noPrimarySource: primary === undefined };
};
