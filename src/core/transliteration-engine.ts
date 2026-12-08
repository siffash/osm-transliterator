import { type Language, type Spelling, validateLanguage } from "transliterate-any-to-any";
import type { DirectWrite, Fill, OsmType } from "./gap-analyzer";
import { normalizeText } from "./normalize";

export class TransliteratorUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TransliteratorUnavailableError";
  }
}

export type TransliterateOptions = { from: Language; to: Language; spelling: Spelling };

export type Transliterate = (texts: string[], options: TransliterateOptions) => Promise<string[]>;

export type WriteEntry = { osmType: OsmType; osmId: number; tags: Record<string, string> };

export type WriteBatch = { entries: WriteEntry[] };

export type Write = (batch: WriteBatch) => Promise<Record<string, number>>;

export type Warn = (message: string) => void;

export type TransliterationEngineOptions = {
  transliterate: Transliterate;
  write: Write;
  warn: Warn;
};

export type FeaturePlan = {
  fills: readonly Fill[];
  directWrites: readonly DirectWrite[];
  noPrimarySource?: boolean;
};

export type SkipCounts = {
  validation: number;
  emptyResult: number;
  transliterationError: number;
  transliterationErrorsByPair: Record<string, number>;
};

export type FlushCounts = SkipCounts & { totals: Record<string, number> };

export type BucketTarget = { osmType: OsmType; osmId: number };

export type TransliterationEngine = {
  addFeature(plan: FeaturePlan): void;
  flush(): Promise<FlushCounts>;
  getTotals(): Record<string, number>;
  getSkipCounts(): SkipCounts;
};

const MAX_REPORT_LINES_PER_PAIR = 10;

const MAX_REPORTED_TEXT_LENGTH = 200;

const SKIPPED = Symbol("skipped");

type Bucket = {
  from: Language;
  to: Language;
  pair: string;
  key: string;
  texts: string[];
  targets: BucketTarget[];
};

type ReadyEntry = {
  osmType: OsmType;
  osmId: number;
  key: string;
  value: string;
  countsFor: string;
};

type Tally = { emptyResult: number; errorsByPair: Map<string, number> };

type FeatureTags = { osmType: OsmType; osmId: number; tags: Map<string, string> };

type CallOutcome = { ok: true; results: unknown[] } | { ok: false; failure: string };

const languagePair = (from: string, to: string): string => `${from}->${to}`;

const countOf = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const clip = (text: string): string => Array.from(text).slice(0, MAX_REPORTED_TEXT_LENGTH).join("");

const isBlank = (value: unknown): boolean => typeof value !== "string" || value.trim() === "";

const addTo = (counts: Map<string, number>, key: string, count: number): void => {
  counts.set(key, (counts.get(key) ?? 0) + count);
};

const sumOf = (counts: Map<string, number>): number => {
  let sum = 0;
  for (const count of counts.values()) sum += count;
  return sum;
};

const mergeByFeature = (entries: readonly ReadyEntry[]): WriteBatch => {
  const features = new Map<string, FeatureTags>();
  for (const { osmType, osmId, key, value } of entries) {
    const id = `${osmType}${osmId}`;
    let feature = features.get(id);
    if (!feature) {
      feature = { osmType, osmId, tags: new Map() };
      features.set(id, feature);
    }
    if (!feature.tags.has(key)) feature.tags.set(key, value);
  }
  return {
    entries: [...features.values()].map(({ osmType, osmId, tags }) => ({
      osmType,
      osmId,
      tags: Object.fromEntries(tags),
    })),
  };
};

class Engine implements TransliterationEngine {
  private readonly transliterate: Transliterate;
  private readonly write: Write;
  private readonly warn: Warn;
  private buckets = new Map<string, Bucket>();
  private directQueue: DirectWrite[] = [];
  private queuedValidationSkips = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly totals = new Map<string, number>();
  private validationSkips = 0;
  private emptyResultSkips = 0;
  private readonly errorsByPair = new Map<string, number>();
  private readonly reportLines = new Map<string, number>();

  constructor({ transliterate, write, warn }: TransliterationEngineOptions) {
    this.transliterate = transliterate;
    this.write = write;
    this.warn = warn;
  }

  addFeature(plan: FeaturePlan): void {
    for (const fill of plan.fills) this.acceptFill(fill);
    this.directQueue.push(...plan.directWrites);
  }

  flush(): Promise<FlushCounts> {
    const buckets = [...this.buckets.values()];
    const directs = this.directQueue;
    const validation = this.queuedValidationSkips;
    this.buckets = new Map();
    this.directQueue = [];
    this.queuedValidationSkips = 0;
    const run = this.tail.then(() => this.flushTaken(buckets, directs, validation));
    this.tail = run.catch(() => undefined);
    return run;
  }

  getTotals(): Record<string, number> {
    return Object.fromEntries(this.totals);
  }

  getSkipCounts(): SkipCounts {
    return {
      validation: this.validationSkips,
      emptyResult: this.emptyResultSkips,
      transliterationError: sumOf(this.errorsByPair),
      transliterationErrorsByPair: Object.fromEntries(this.errorsByPair),
    };
  }

  private acceptFill(fill: Fill): void {
    const from = fill.fromLanguage as Language;
    const to = fill.toLanguage as Language;
    const text = normalizeText(fill.text);
    if (!validateLanguage(from, text)) {
      this.validationSkips++;
      this.queuedValidationSkips++;
      return;
    }
    const pair = languagePair(from, to);
    let bucket = this.buckets.get(pair);
    if (!bucket) {
      bucket = { from, to, pair, key: fill.key, texts: [], targets: [] };
      this.buckets.set(pair, bucket);
    }
    bucket.texts.push(text);
    bucket.targets.push({ osmType: fill.osmType, osmId: fill.osmId });
  }

  private async flushTaken(
    buckets: Bucket[],
    directs: DirectWrite[],
    validation: number,
  ): Promise<FlushCounts> {
    const tally: Tally = { emptyResult: 0, errorsByPair: new Map() };
    const prepared = buckets.map(bucket => this.prepareBucket(bucket, tally));
    for (const pending of prepared) pending.catch(() => undefined);
    const entries: ReadyEntry[] = [];
    try {
      for (const pending of prepared) entries.push(...(await pending));
    } catch (error) {
      await Promise.allSettled(prepared);
      throw error;
    }
    for (const { osmType, osmId, key, value, countsFor } of directs) {
      entries.push({ osmType, osmId, key, value, countsFor });
    }
    const languages = new Map<string, string>();
    for (const { key, countsFor } of entries) {
      if (!languages.has(key)) languages.set(key, countsFor);
    }
    const batch = mergeByFeature(entries);
    const written = batch.entries.length === 0 ? {} : await this.write(batch);
    const totals = new Map<string, number>();
    for (const [key, count] of Object.entries(written)) {
      addTo(totals, languages.get(key) ?? key, count);
    }
    for (const [language, count] of totals) addTo(this.totals, language, count);
    this.emptyResultSkips += tally.emptyResult;
    for (const [pair, count] of tally.errorsByPair) addTo(this.errorsByPair, pair, count);
    return {
      totals: Object.fromEntries(totals),
      validation,
      emptyResult: tally.emptyResult,
      transliterationError: sumOf(tally.errorsByPair),
      transliterationErrorsByPair: Object.fromEntries(tally.errorsByPair),
    };
  }

  private async prepareBucket(bucket: Bucket, tally: Tally): Promise<ReadyEntry[]> {
    const values = await this.transliterateBucket(bucket, tally);
    const entries: ReadyEntry[] = [];
    values.forEach((value, index) => {
      if (value === SKIPPED) return;
      if (isBlank(value)) {
        tally.emptyResult++;
        return;
      }
      const { osmType, osmId } = bucket.targets[index];
      entries.push({
        osmType,
        osmId,
        key: bucket.key,
        value: value as string,
        countsFor: bucket.to,
      });
    });
    return entries;
  }

  private async transliterateBucket(bucket: Bucket, tally: Tally): Promise<unknown[]> {
    const { texts, targets, pair } = bucket;
    const batch = await this.call(texts, bucket);
    if (batch.ok) return batch.results;
    this.report(
      pair,
      `Transliteration ${pair} failed for a batch of ${countOf(texts.length, "text")}: ${batch.failure}; retrying one text at a time`,
    );
    const values: unknown[] = [];
    for (let index = 0; index < texts.length; index++) {
      const single = await this.call([texts[index]], bucket);
      if (single.ok) {
        values.push(single.results[0]);
        continue;
      }
      const { osmType, osmId } = targets[index];
      addTo(tally.errorsByPair, pair, 1);
      this.report(
        pair,
        `Transliteration ${pair} failed for ${osmType}${osmId} "${clip(texts[index])}": ${single.failure}; skipped`,
      );
      values.push(SKIPPED);
    }
    return values;
  }

  private async call(texts: string[], bucket: Bucket): Promise<CallOutcome> {
    let results: unknown;
    try {
      results = await this.transliterate([...texts], {
        from: bucket.from,
        to: bucket.to,
        spelling: "established",
      });
    } catch (error) {
      if (error instanceof TransliteratorUnavailableError) throw error;
      return { ok: false, failure: describeError(error) };
    }
    if (!Array.isArray(results)) {
      return {
        ok: false,
        failure: `returned no list of results for ${countOf(texts.length, "text")}`,
      };
    }
    if (results.length !== texts.length) {
      return {
        ok: false,
        failure: `returned ${countOf(results.length, "result")} for ${countOf(texts.length, "text")}`,
      };
    }
    return { ok: true, results };
  }

  private report(pair: string, line: string): void {
    const printed = this.reportLines.get(pair) ?? 0;
    if (printed > MAX_REPORT_LINES_PER_PAIR) return;
    this.reportLines.set(pair, printed + 1);
    this.warn(
      printed < MAX_REPORT_LINES_PER_PAIR
        ? line
        : `Transliteration ${pair}: further failures of this pair are only counted`,
    );
  }
}

export const createTransliterationEngine = (
  options: TransliterationEngineOptions,
): TransliterationEngine => new Engine(options);
