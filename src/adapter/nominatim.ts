import type { BoundaryChainItem } from "../core/boundary-index";
import type { FeatureLocation } from "../index";

export type CountryBoundary = { id: string; defaultLanguage?: string };

export type FindCountryBoundary = (
  countryCode: string,
) => Promise<CountryBoundary | undefined | null>;

export type Fetch = (
  url: string,
  init: { signal: AbortSignal },
) => Promise<Pick<Response, "status" | "text">>;

export type NominatimAdapterOptions = {
  nominatimUrl: string;
  findCountryBoundary: FindCountryBoundary;
  fetch?: Fetch;
  retryDelaysMs?: readonly number[];
  warn?: (line: string) => void;
};

export type Located = { location: FeatureLocation; ignoredEntries: string[] };

export type NominatimAdapter = {
  locate: (lat: number, lon: number, signal?: AbortSignal) => Promise<Located>;
  readDataDate: () => Promise<string>;
  findDefaultLanguages: (ids: readonly string[]) => Promise<Map<string, string | null>>;
};

export const REQUEST_TIMEOUT_MS = 60_000;

export const RETRY_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000, 60_000, 60_000, 60_000,
];

export class NominatimUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NominatimUnavailableError";
  }
}

class TemporaryRequestError extends Error {}

const NO_DATA_ERROR = "Unable to geocode";
const LOOKUP_BATCH_SIZE = 50;
const EXCERPT_LENGTH = 300;

const OSM_TYPE_LETTERS = new Map([
  ["n", "N"],
  ["node", "N"],
  ["w", "W"],
  ["way", "W"],
  ["r", "R"],
  ["relation", "R"],
]);

type Boundary = { id: string; level: number };

type DetailsData = { boundaries: Boundary[]; ignoredKeys: string[]; countryCode?: string };

type ReverseResult =
  | { kind: "noData" }
  | { kind: "place"; placeId: string }
  | { kind: "country"; countryCode?: string };

type Reply = { label: string; body: unknown };

const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const isTemporaryStatus = (status: number): boolean => status === 429 || status >= 500;

const PERMANENT_FETCH_CODE =
  /^(ERR_INVALID_URL|ERR_SSL_.+|ERR_TLS_.+|CERT_.+|UNABLE_TO_.+|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|HOSTNAME_MISMATCH)$/;

const PERMANENT_FETCH_MESSAGES = new Set(["bad port", "unknown scheme"]);

const isPermanentFetchFailure = (thrown: unknown): boolean => {
  const seen = new Set<unknown>();
  const pending: unknown[] = [thrown];
  while (pending.length > 0) {
    const next = pending.pop();
    if (!(next instanceof Error) || seen.has(next)) continue;
    seen.add(next);
    const code = (next as { code?: unknown }).code;
    if (PERMANENT_FETCH_MESSAGES.has(next.message)) return true;
    if (typeof code === "string" && PERMANENT_FETCH_CODE.test(code)) return true;
    pending.push(next.cause);
    if (next instanceof AggregateError) pending.push(...next.errors);
  }
  return false;
};

const describeDuration = (ms: number): string => {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isAbsent = (value: unknown): boolean => value === undefined || value === null || value === "";

const excerpt = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > EXCERPT_LENGTH ? `${flat.slice(0, EXCERPT_LENGTH)}…` : flat;
};

const describeValue = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" ? String(value) : JSON.stringify(value);

const describeError = (error: unknown): string =>
  isObject(error)
    ? `error code ${describeValue(error.code)}: ${describeValue(error.message)}`
    : `error ${JSON.stringify(error)}`;

const describeThrown = (thrown: unknown, seen: Set<unknown> = new Set()): string => {
  if (!(thrown instanceof Error)) return String(thrown);
  seen.add(thrown);
  const message = thrown.message.trim();
  const code = (thrown as { code?: unknown }).code;
  const head = [
    typeof code === "string" && code !== "" && !message.includes(code) ? code : "",
    message,
  ]
    .filter(part => part !== "")
    .join(": ");
  const inner =
    thrown instanceof AggregateError
      ? thrown.errors.filter(error => !seen.has(error)).map(error => describeThrown(error, seen))
      : [];
  const text = [head, ...inner].filter(part => part !== "").join("; ") || thrown.name;
  const { cause } = thrown;
  return cause === undefined || cause === null || seen.has(cause)
    ? text
    : `${text} (cause: ${describeThrown(cause, seen)})`;
};

const readCountryCode = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const code = value.trim().toLowerCase();
  return code === "" ? undefined : code;
};

const readAdminLevel = (value: unknown): number | undefined => {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value);
  return undefined;
};

const readOsmId = (value: unknown): string | undefined => {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const id = Number(value.trim());
    return Number.isSafeInteger(id) && id > 0 ? String(id) : undefined;
  }
  return undefined;
};

const chainId = (osmType: unknown, osmId: unknown): string | undefined => {
  const letter =
    typeof osmType === "string" ? OSM_TYPE_LETTERS.get(osmType.trim().toLowerCase()) : undefined;
  const id = readOsmId(osmId);
  return letter === undefined || id === undefined ? undefined : `${letter}${id}`;
};

const isSyntheticCountryResult = (body: Record<string, unknown>): boolean =>
  isAbsent(body.place_id) &&
  isAbsent(body.osm_type) &&
  isAbsent(body.osm_id) &&
  body.category === "place" &&
  body.type === "country";

type Loading<T> = { promise: Promise<T>; signal?: AbortSignal };

const stoppedByOther = (loading: Loading<unknown>, signal: AbortSignal | undefined): boolean =>
  loading.signal !== signal && loading.signal?.aborted === true;

const share = async <T>(
  cache: Map<string, Loading<T>>,
  key: string,
  signal: AbortSignal | undefined,
  load: () => Promise<T>,
): Promise<T> => {
  for (;;) {
    let loading = cache.get(key);
    if (!loading) {
      const started: Loading<T> = { promise: load(), signal };
      cache.set(key, started);
      started.promise.catch(() => {
        if (cache.get(key) === started) cache.delete(key);
      });
      loading = started;
    }
    try {
      return await loading.promise;
    } catch (error) {
      if (!stoppedByOther(loading, signal)) throw error;
      signal?.throwIfAborted();
    }
  }
};

export const createNominatimAdapter = ({
  nominatimUrl,
  findCountryBoundary,
  fetch: fetchFn = fetch,
  retryDelaysMs = RETRY_DELAYS_MS,
  warn = () => {},
}: NominatimAdapterOptions): NominatimAdapter => {
  const baseUrl = nominatimUrl.replace(/\/+$/, "");
  const detailsCache = new Map<string, Loading<DetailsData>>();
  const defaultLanguages = new Map<string, string | null>();
  const lookups = new Map<string, Loading<void>>();
  const countryBoundaries = new Map<string, Loading<BoundaryChainItem | null>>();

  const request = async (
    url: string,
    label: string,
    stopSignal: AbortSignal | undefined,
  ): Promise<Reply> => {
    stopSignal?.throwIfAborted();
    const controller = new AbortController();
    let rejectEarly: (error: unknown) => void = () => {};
    const endedEarly = new Promise<never>((_, reject) => {
      rejectEarly = reject;
    });
    const timer = setTimeout(() => {
      rejectEarly(new Error("timed out"));
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    const onStop = () => {
      rejectEarly(stopSignal?.reason);
      controller.abort();
    };
    stopSignal?.addEventListener("abort", onStop, { once: true });
    let status: number;
    let text: string;
    try {
      const exchange = (async () => {
        const response = await fetchFn(url, { signal: controller.signal });
        return { status: response.status, text: await response.text() };
      })();
      exchange.catch(() => {});
      ({ status, text } = await Promise.race([exchange, endedEarly]));
    } catch (error) {
      if (stopSignal?.aborted) throw stopSignal.reason;
      if (controller.signal.aborted) {
        throw new TemporaryRequestError(
          `${label}: no complete reply within ${REQUEST_TIMEOUT_MS / 1000} seconds (timed out)`,
          { cause: error },
        );
      }
      const message = `${label}: request failed: ${describeThrown(error)}`;
      throw isPermanentFetchFailure(error)
        ? new Error(message, { cause: error })
        : new TemporaryRequestError(message, { cause: error });
    } finally {
      clearTimeout(timer);
      stopSignal?.removeEventListener("abort", onStop);
    }
    let body: unknown;
    let isJson = true;
    try {
      body = JSON.parse(text);
    } catch {
      isJson = false;
    }
    if (status !== 200) {
      const detail =
        isJson && isObject(body) && "error" in body ? describeError(body.error) : excerpt(text);
      const message = `${label}: HTTP ${status}: ${detail}`;
      throw isTemporaryStatus(status) ? new TemporaryRequestError(message) : new Error(message);
    }
    if (!isJson) throw new Error(`${label}: the reply is not valid JSON: ${excerpt(text)}`);
    return { label, body };
  };

  const get = async (path: string, query: string, stopSignal?: AbortSignal): Promise<Reply> => {
    const url = `${baseUrl}${path}?${query}`;
    const label = `Nominatim GET ${url}`;
    const startedAt = Date.now();
    for (let retry = 0; ; retry++) {
      try {
        const reply = await request(url, label, stopSignal);
        if (retry > 0) warn(`${label}: answered on retry ${retry} of ${retryDelaysMs.length}`);
        return reply;
      } catch (error) {
        if (!(error instanceof TemporaryRequestError)) throw error;
        if (retry === retryDelaysMs.length) {
          throw new NominatimUnavailableError(
            retry === 0
              ? error.message
              : `${error.message} (still failing after ${retry} ${retry === 1 ? "retry" : "retries"} over ${describeDuration(Date.now() - startedAt)})`,
            { cause: error.cause ?? error },
          );
        }
        const delayMs = retryDelaysMs[retry];
        warn(
          `${error.message}; retry ${retry + 1} of ${retryDelaysMs.length} in ${describeDuration(delayMs)}`,
        );
        await pause(delayMs, stopSignal);
      }
    }
  };

  const reverse = async (
    lat: number,
    lon: number,
    stopSignal: AbortSignal | undefined,
  ): Promise<ReverseResult> => {
    const { label, body } = await get(
      "/reverse",
      `lat=${encodeURIComponent(String(lat))}&lon=${encodeURIComponent(String(lon))}&zoom=15&layer=address&format=jsonv2`,
      stopSignal,
    );
    if (!isObject(body)) throw new Error(`${label}: the reply is not a JSON object`);
    if ("error" in body) {
      if (body.error === NO_DATA_ERROR) return { kind: "noData" };
      throw new Error(`${label}: ${describeError(body.error)}`);
    }
    if (
      typeof body.place_id === "number" ||
      (typeof body.place_id === "string" && body.place_id !== "")
    ) {
      return { kind: "place", placeId: String(body.place_id) };
    }
    if (isSyntheticCountryResult(body)) {
      const address = isObject(body.address) ? body.address : {};
      return { kind: "country", countryCode: readCountryCode(address.country_code) };
    }
    throw new Error(
      `${label}: the reply has no place_id and is not the synthetic country result: ${excerpt(JSON.stringify(body))}`,
    );
  };

  const readBoundaries = (label: string, address: unknown[]): Omit<DetailsData, "countryCode"> => {
    const boundaries: Boundary[] = [];
    const ignoredKeys: string[] = [];
    address.forEach((entry, index) => {
      if (!isObject(entry) || typeof entry.isaddress !== "boolean") {
        throw new Error(`${label}: address entry ${index} has no boolean isaddress`);
      }
      if (!entry.isaddress) return;
      if (entry.class !== "boundary" || entry.type !== "administrative") return;
      const level = readAdminLevel(entry.admin_level);
      if (isAbsent(entry.osm_id)) {
        if (level !== 2) ignoredKeys.push(level === undefined ? "unknown" : String(level));
        return;
      }
      if (level === undefined) {
        ignoredKeys.push("unknown");
        return;
      }
      const id = chainId(entry.osm_type, entry.osm_id);
      if (id === undefined) {
        throw new Error(
          `${label}: address entry ${index} has an unusable osm_type ${JSON.stringify(entry.osm_type)} or osm_id ${JSON.stringify(entry.osm_id)}`,
        );
      }
      boundaries.push({ id, level });
    });
    boundaries.sort((a, b) => b.level - a.level);
    return { boundaries, ignoredKeys };
  };

  const loadDetails = async (
    placeId: string,
    stopSignal: AbortSignal | undefined,
  ): Promise<DetailsData> => {
    const { label, body } = await get(
      "/details",
      `place_id=${encodeURIComponent(placeId)}&addressdetails=1&format=json`,
      stopSignal,
    );
    if (!isObject(body)) throw new Error(`${label}: the reply is not a JSON object`);
    if ("error" in body) throw new Error(`${label}: ${describeError(body.error)}`);
    if (!Array.isArray(body.address)) throw new Error(`${label}: the reply has no address list`);
    return {
      ...readBoundaries(label, body.address),
      countryCode: readCountryCode(body.country_code),
    };
  };

  const details = (placeId: string, stopSignal: AbortSignal | undefined): Promise<DetailsData> =>
    share(detailsCache, placeId, stopSignal, () => loadDetails(placeId, stopSignal));

  const loadCountryBoundary = async (countryCode: string): Promise<BoundaryChainItem | null> => {
    const found = await findCountryBoundary(countryCode);
    const item: BoundaryChainItem | null = found
      ? found.defaultLanguage === undefined
        ? { id: found.id }
        : { id: found.id, defaultLanguage: found.defaultLanguage }
      : null;
    if (item) defaultLanguages.set(item.id, item.defaultLanguage ?? null);
    return item;
  };

  const countryBoundary = (countryCode: string): Promise<BoundaryChainItem | null> =>
    share(countryBoundaries, countryCode, undefined, () => loadCountryBoundary(countryCode));

  const findDefaultLanguages = async (
    ids: readonly string[],
    stopSignal?: AbortSignal,
  ): Promise<Map<string, string | null>> => {
    const unique = [...new Set(ids)];
    const found = new Map<string, string | null>();
    for (let start = 0; start < unique.length; start += LOOKUP_BATCH_SIZE) {
      const batch = unique.slice(start, start + LOOKUP_BATCH_SIZE);
      const { label, body } = await get(
        "/lookup",
        `osm_ids=${batch.join(",")}&extratags=1&format=jsonv2`,
        stopSignal,
      );
      if (!Array.isArray(body)) {
        throw new Error(
          isObject(body) && "error" in body
            ? `${label}: ${describeError(body.error)}`
            : `${label}: the reply is not a JSON array`,
        );
      }
      const wanted = new Set(batch);
      body.forEach((result, index) => {
        const id = isObject(result) ? chainId(result.osm_type, result.osm_id) : undefined;
        if (id === undefined) {
          throw new Error(`${label}: result ${index} has no usable osm_type and osm_id`);
        }
        if (!wanted.has(id)) return;
        const extratags = isObject(result) && isObject(result.extratags) ? result.extratags : {};
        const value = extratags.default_language;
        found.set(id, typeof value === "string" ? value : null);
      });
    }
    return found;
  };

  const startLookup = (ids: string[], stopSignal: AbortSignal | undefined): void => {
    const loading: Loading<void> = {
      promise: findDefaultLanguages(ids, stopSignal).then(found => {
        for (const id of ids) defaultLanguages.set(id, found.get(id) ?? null);
      }),
      signal: stopSignal,
    };
    for (const id of ids) lookups.set(id, loading);
    const forget = () => {
      for (const id of ids) if (lookups.get(id) === loading) lookups.delete(id);
    };
    loading.promise.then(forget, forget);
  };

  const lookUpDefaultLanguages = async (
    ids: string[],
    stopSignal: AbortSignal | undefined,
  ): Promise<void> => {
    for (;;) {
      const uncached = [...new Set(ids)].filter(id => !defaultLanguages.has(id));
      const missing = uncached.filter(id => !lookups.has(id));
      if (missing.length > 0) startLookup(missing, stopSignal);
      const pending = [...new Set(uncached.flatMap(id => lookups.get(id) ?? []))];
      let stoppedElsewhere = false;
      for (const loading of pending) {
        try {
          await loading.promise;
        } catch (error) {
          if (!stoppedByOther(loading, stopSignal)) throw error;
          stoppedElsewhere = true;
        }
      }
      if (!stoppedElsewhere) return;
      stopSignal?.throwIfAborted();
    }
  };

  const readDataDate = async (): Promise<string> => {
    const { label, body } = await get("/status", "format=json");
    if (!isObject(body)) throw new Error(`${label}: the reply is not a JSON object`);
    if (body.status !== 0) {
      throw new Error(
        `${label}: Nominatim reports status ${describeValue(body.status)}: ${describeValue(body.message)}`,
      );
    }
    if (typeof body.data_updated !== "string" || body.data_updated.trim() === "") {
      throw new Error(`${label}: the reply has no data_updated: ${excerpt(JSON.stringify(body))}`);
    }
    return body.data_updated;
  };

  const locate = async (lat: number, lon: number, stopSignal?: AbortSignal): Promise<Located> => {
    const reverseResult = await reverse(lat, lon, stopSignal);
    if (reverseResult.kind === "noData") return { location: { chain: [] }, ignoredEntries: [] };
    const { boundaries, ignoredKeys, countryCode } =
      reverseResult.kind === "place"
        ? await details(reverseResult.placeId, stopSignal)
        : { boundaries: [], ignoredKeys: [], countryCode: reverseResult.countryCode };
    const ignoredEntries = [...ignoredKeys];
    const ids = boundaries.map(boundary => boundary.id);
    if (!boundaries.some(boundary => boundary.level === 2)) {
      const country = countryCode === undefined ? null : await countryBoundary(countryCode);
      if (country) ids.push(country.id);
      else ignoredEntries.push("country");
    }
    await lookUpDefaultLanguages(ids, stopSignal);
    const chain = ids.map(id => {
      const defaultLanguage = defaultLanguages.get(id);
      return defaultLanguage === null || defaultLanguage === undefined
        ? { id }
        : { id, defaultLanguage };
    });
    const location: FeatureLocation =
      countryCode === undefined ? { chain } : { chain, countryCode };
    return { location, ignoredEntries };
  };

  return {
    locate,
    readDataDate,
    findDefaultLanguages: ids => findDefaultLanguages(ids),
  };
};
