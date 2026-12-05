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

export type WriteEntry = { osmType: OsmType; osmId: number; value: string };

export type WriteBatch = { key: string; guarded: boolean; entries: WriteEntry[] };

export type Write = (batch: WriteBatch) => Promise<number>;

export type Warn = (message: string) => void;

export type TransliterationEngineOptions = {
  batchSize: number;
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

export type BucketTarget = { osmType: OsmType; osmId: number };

export type PendingBucket = {
  fromLanguage: string;
  toLanguage: string;
  key: string;
  texts: string[];
  targets: BucketTarget[];
};

export type TransliterationEngine = {
  addFeature(plan: FeaturePlan): Promise<void>;
  flushAll(): Promise<void>;
  getTotals(): Record<string, number>;
  getSkipCounts(): SkipCounts;
  getPendingBuckets(): PendingBucket[];
  getPendingDirectWrites(): DirectWrite[];
};

export const MAX_REPORT_LINES_PER_PAIR = 10;

export const MAX_REPORTED_TEXT_LENGTH = 200;

type Bucket = {
  order: number;
  from: Language;
  to: Language;
  pair: string;
  key: string;
  texts: string[];
  targets: BucketTarget[];
};

type ReadyWrite = { batch: WriteBatch; countsFor: string | null };

type CallOutcome = { ok: true; results: unknown[] } | { ok: false; failure: string };

export const languagePair = (from: string, to: string): string => `${from}->${to}`;

const countOf = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const clip = (text: string): string => Array.from(text).slice(0, MAX_REPORTED_TEXT_LENGTH).join("");

const isBlank = (value: unknown): boolean => typeof value !== "string" || value.trim() === "";

const groupDirectWrites = (directWrites: readonly DirectWrite[]): ReadyWrite[] => {
  const groups = new Map<string, ReadyWrite>();
  for (const entry of directWrites) {
    const id = `${entry.guarded ? "guarded" : "unguarded"}\u0000${entry.key}`;
    let group = groups.get(id);
    if (!group) {
      group = {
        batch: { key: entry.key, guarded: entry.guarded, entries: [] },
        countsFor: entry.countsFor,
      };
      groups.set(id, group);
    }
    group.batch.entries.push({ osmType: entry.osmType, osmId: entry.osmId, value: entry.value });
  }
  const all = [...groups.values()];
  return [...all.filter(group => group.batch.guarded), ...all.filter(g => !g.batch.guarded)];
};

class Engine implements TransliterationEngine {
  private readonly batchSize: number;
  private readonly transliterate: Transliterate;
  private readonly write: Write;
  private readonly warn: Warn;
  private buckets = new Map<string, Bucket>();
  private directQueue: DirectWrite[] = [];
  private bucketsCreated = 0;
  private tail: Promise<void> = Promise.resolve();
  private readonly totals = new Map<string, number>();
  private validationSkips = 0;
  private emptyResultSkips = 0;
  private readonly errorsByPair = new Map<string, number>();
  private readonly reportLines = new Map<string, number>();

  constructor({ batchSize, transliterate, write, warn }: TransliterationEngineOptions) {
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw new RangeError(`batch size must be a positive integer, got ${batchSize}`);
    }
    this.batchSize = batchSize;
    this.transliterate = transliterate;
    this.write = write;
    this.warn = warn;
  }

  async addFeature(plan: FeaturePlan): Promise<void> {
    const full: Bucket[] = [];
    for (const fill of plan.fills) {
      const bucket = this.acceptFill(fill);
      if (bucket && bucket.texts.length >= this.batchSize) {
        this.buckets.delete(bucket.pair);
        full.push(bucket);
      }
    }
    full.sort((a, b) => a.order - b.order);
    this.directQueue.push(...plan.directWrites);
    const directs = this.directQueue.length >= this.batchSize ? this.takeDirectQueue() : [];
    if (full.length === 0 && directs.length === 0) return;
    await this.schedule(full, directs);
  }

  async flushAll(): Promise<void> {
    const buckets = [...this.buckets.values()];
    this.buckets = new Map();
    await this.schedule(buckets, this.takeDirectQueue());
  }

  getTotals(): Record<string, number> {
    return Object.fromEntries(this.totals);
  }

  getSkipCounts(): SkipCounts {
    let transliterationError = 0;
    for (const count of this.errorsByPair.values()) transliterationError += count;
    return {
      validation: this.validationSkips,
      emptyResult: this.emptyResultSkips,
      transliterationError,
      transliterationErrorsByPair: Object.fromEntries(this.errorsByPair),
    };
  }

  getPendingBuckets(): PendingBucket[] {
    return [...this.buckets.values()].map(bucket => ({
      fromLanguage: bucket.from,
      toLanguage: bucket.to,
      key: bucket.key,
      texts: [...bucket.texts],
      targets: bucket.targets.map(target => ({ ...target })),
    }));
  }

  getPendingDirectWrites(): DirectWrite[] {
    return this.directQueue.map(entry => ({ ...entry }));
  }

  private acceptFill(fill: Fill): Bucket | undefined {
    const from = fill.fromLanguage as Language;
    const to = fill.toLanguage as Language;
    const text = normalizeText(fill.text);
    if (!validateLanguage(from, text)) {
      this.validationSkips++;
      return undefined;
    }
    const pair = languagePair(from, to);
    let bucket = this.buckets.get(pair);
    if (!bucket) {
      bucket = {
        order: this.bucketsCreated++,
        from,
        to,
        pair,
        key: fill.key,
        texts: [],
        targets: [],
      };
      this.buckets.set(pair, bucket);
    }
    bucket.texts.push(text);
    bucket.targets.push({ osmType: fill.osmType, osmId: fill.osmId });
    return bucket;
  }

  private takeDirectQueue(): DirectWrite[] {
    const taken = this.directQueue;
    this.directQueue = [];
    return taken;
  }

  private schedule(buckets: Bucket[], directs: DirectWrite[]): Promise<void> {
    const run = this.tail.then(() => this.flush(buckets, directs));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async flush(buckets: Bucket[], directs: DirectWrite[]): Promise<void> {
    const prepared = buckets.map(bucket => this.prepareBucket(bucket));
    for (const pending of prepared) pending.catch(() => undefined);
    try {
      for (const pending of prepared) {
        const ready = await pending;
        if (ready) await this.send(ready);
      }
      for (const ready of groupDirectWrites(directs)) await this.send(ready);
    } catch (error) {
      await Promise.allSettled(prepared);
      throw error;
    }
  }

  private async send({ batch, countsFor }: ReadyWrite): Promise<void> {
    const count = await this.write(batch);
    if (countsFor !== null) this.totals.set(countsFor, (this.totals.get(countsFor) ?? 0) + count);
  }

  private async prepareBucket(bucket: Bucket): Promise<ReadyWrite | undefined> {
    const values = await this.transliterateBucket(bucket);
    const entries: WriteEntry[] = [];
    values.forEach((value, index) => {
      if (value === undefined) return;
      if (isBlank(value)) {
        this.emptyResultSkips++;
        return;
      }
      const { osmType, osmId } = bucket.targets[index];
      entries.push({ osmType, osmId, value: value as string });
    });
    if (entries.length === 0) return undefined;
    return { batch: { key: bucket.key, guarded: true, entries }, countsFor: bucket.to };
  }

  private async transliterateBucket(bucket: Bucket): Promise<unknown[]> {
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
      this.errorsByPair.set(pair, (this.errorsByPair.get(pair) ?? 0) + 1);
      this.report(
        pair,
        `Transliteration ${pair} failed for ${osmType}${osmId} "${clip(texts[index])}": ${single.failure}; skipped`,
      );
      values.push(undefined);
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
