import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findChainDefaultLanguage } from "../core/boundary-index";
import {
  type CountryBoundary,
  createNominatimAdapter,
  type Fetch,
  type NominatimAdapterOptions,
  NominatimUnavailableError,
  REQUEST_TIMEOUT_MS,
  RETRY_DELAYS_MS,
} from "./nominatim";

const BASE_URL = "http://nominatim.test";

type Served = { status?: number; body: unknown } | { status?: number; raw: string };

type World = {
  reverse?: Record<string, Served>;
  details?: Record<string, Served>;
  lookup?: Record<string, string | null>;
  lookupReply?: Served;
  status?: Served;
};

const ok = (body: unknown): Served => ({ body });

const served = (reply: Served) => ({
  status: reply.status ?? 200,
  text: async () => ("raw" in reply ? reply.raw : JSON.stringify(reply.body)),
});

const route = (url: URL) => url.pathname.slice(url.pathname.lastIndexOf("/"));

const OSM_TYPE_WORDS: Record<string, string> = { N: "node", W: "way", R: "relation" };

const fakeNominatim = (world: World) => {
  const calls: URL[] = [];
  const fetch: Fetch = async url => {
    const parsed = new URL(url);
    calls.push(parsed);
    const params = parsed.searchParams;
    if (route(parsed) === "/reverse") {
      if (params.get("zoom") === "3") {
        return served(ok({ place_id: `country-zoom-${params.get("lat")}` }));
      }
      const reply = world.reverse?.[`${params.get("lat")},${params.get("lon")}`];
      return served(reply ?? ok({ error: "Unable to geocode" }));
    }
    if (route(parsed) === "/details") {
      const reply = world.details?.[params.get("place_id") ?? ""];
      return served(
        reply ?? { status: 404, body: { error: { code: 404, message: "No place found." } } },
      );
    }
    if (route(parsed) === "/lookup") {
      if (world.lookupReply) return served(world.lookupReply);
      const results = (params.get("osm_ids") ?? "")
        .split(",")
        .filter(id => world.lookup && id in world.lookup)
        .map(id => {
          const defaultLanguage = world.lookup?.[id];
          return {
            place_id: 1,
            osm_type: OSM_TYPE_WORDS[id[0]],
            osm_id: Number(id.slice(1)),
            category: "boundary",
            type: "administrative",
            extratags:
              defaultLanguage === null ? { name: "x" } : { default_language: defaultLanguage },
          };
        })
        .reverse();
      return served(ok(results));
    }
    if (route(parsed) === "/status" && world.status) return served(world.status);
    return served({ status: 404, raw: "not found" });
  };
  const callsTo = (path: string) => calls.filter(call => route(call) === path);
  const lookedUpIds = () =>
    callsTo("/lookup").flatMap(call => (call.searchParams.get("osm_ids") ?? "").split(","));
  return { fetch, calls, callsTo, lookedUpIds };
};

type Entry = Record<string, unknown>;

const admin = (id: string | undefined, level: unknown, extra: Entry = {}): Entry => ({
  localname: `boundary ${id ?? "without id"}`,
  ...(id === undefined ? {} : { osm_type: id[0], osm_id: Number(id.slice(1)) }),
  class: "boundary",
  type: "administrative",
  admin_level: level,
  rank_address: 10,
  isaddress: true,
  ...extra,
});

const countryEntry: Entry = {
  localname: "Canada",
  class: "place",
  type: "country",
  rank_address: 4,
  isaddress: true,
};

const place = (placeId: number): Served => ok({ place_id: placeId, category: "place", type: "x" });

const detailsReply = (address: Entry[], countryCode?: unknown): Served =>
  ok({
    place_id: 1,
    category: "place",
    type: "suburb",
    ...(countryCode === undefined ? {} : { country_code: countryCode }),
    address,
  });

const countingAdapter = (options: NominatimAdapterOptions) => {
  const adapter = createNominatimAdapter(options);
  const counts = new Map<string, number>();
  return {
    ...adapter,
    locate: async (lat: number, lon: number, signal?: AbortSignal) => {
      const { location, ignoredEntries } = await adapter.locate(lat, lon, signal);
      for (const key of ignoredEntries) counts.set(key, (counts.get(key) ?? 0) + 1);
      return location;
    },
    locateWithEntries: adapter.locate,
    ignoredEntryCounts: () => Object.fromEntries(counts),
  };
};

const fakeCountries = (boundaries: Record<string, CountryBoundary | undefined> = {}) =>
  vi.fn(async (code: string) => boundaries[code]);

const setUp = (
  world: World,
  findCountryBoundary: (code: string) => Promise<CountryBoundary | undefined> = fakeCountries(),
  nominatimUrl = BASE_URL,
) => {
  const nominatim = fakeNominatim(world);
  const adapter = countingAdapter({
    retryDelaysMs: [],
    nominatimUrl,
    findCountryBoundary,
    fetch: nominatim.fetch,
  });
  return { ...nominatim, adapter, findCountryBoundary };
};

const CANADA = { id: "R1428125", defaultLanguage: "en" };

afterEach(() => {
  vi.useRealTimers();
});

describe("timeout", () => {
  const hanging: Fetch = (_url, { signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    });

  const answeringUntil = (path: string): Fetch => {
    const { fetch } = fakeNominatim({
      reverse: { "1,2": place(10) },
      details: { 10: detailsReply([admin("R4", 4)], "ca") },
      lookup: { R4: "fr" },
    });
    return (url, init) => (route(new URL(url)) === path ? hanging(url, init) : fetch(url, init));
  };

  it.each(["/reverse", "/details", "/lookup"])(
    "aborts a %s request that never answers after 60 seconds and fails",
    async path => {
      vi.useFakeTimers();
      const adapter = countingAdapter({
        retryDelaysMs: [],
        nominatimUrl: BASE_URL,
        findCountryBoundary: fakeCountries({ ca: { id: "R1" } }),
        fetch: answeringUntil(path),
      });
      let settled = false;
      const location = adapter.locate(1, 2);
      location.then(
        () => (settled = true),
        () => (settled = true),
      );
      const failure = expect(location).rejects.toThrow(
        new RegExp(`${path}\\?.*no complete reply within 60 seconds`),
      );
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await failure;
    },
  );

  it("times out when the headers arrive but the body never does", async () => {
    vi.useFakeTimers();
    const adapter = countingAdapter({
      retryDelaysMs: [],
      nominatimUrl: BASE_URL,
      findCountryBoundary: fakeCountries(),
      fetch: async () => ({ status: 200, text: () => new Promise<string>(() => {}) }),
    });
    const failure = expect(adapter.locate(1, 2)).rejects.toThrow(/\/reverse\?.*timed out/);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await failure;
  });

  it("leaves no timer running after requests that answer", async () => {
    vi.useFakeTimers();
    const { adapter, callsTo } = setUp(
      {
        reverse: { "1,2": place(10) },
        details: { 10: detailsReply([admin("R4", 4)], "ca") },
        lookup: { R4: "fr" },
      },
      fakeCountries({ ca: CANADA }),
    );
    await adapter.locate(1, 2);
    expect(callsTo("/lookup")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer running after a request that fails", async () => {
    vi.useFakeTimers();
    const { adapter } = setUp({ reverse: { "1,2": { status: 500, raw: "boom" } } });
    await expect(adapter.locate(1, 2)).rejects.toThrow(/HTTP 500/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("names the request when fetch itself fails", async () => {
    const adapter = countingAdapter({
      retryDelaysMs: [],
      nominatimUrl: BASE_URL,
      findCountryBoundary: fakeCountries(),
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(adapter.locate(1, 2)).rejects.toThrow(/\/reverse\?.*fetch failed/);
  });
});

describe("the cause of a failed fetch", () => {
  const failingWith = (thrown: unknown) =>
    countingAdapter({
      retryDelaysMs: [],
      nominatimUrl: BASE_URL,
      findCountryBoundary: fakeCountries(),
      fetch: async () => {
        throw thrown;
      },
    });

  it("names the cause of a failed fetch, with its code", async () => {
    const socketError = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
    const adapter = failingWith(new TypeError("fetch failed", { cause: socketError }));
    await expect(adapter.locate(1, 2)).rejects.toThrow(
      /\/reverse\?.*: request failed: fetch failed \(cause: UND_ERR_SOCKET: other side closed\)$/,
    );
  });

  it("names each error of an aggregate cause", async () => {
    const refused = (address: string) =>
      Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: "ECONNREFUSED" });
    const aggregate = Object.assign(
      new AggregateError([refused("::1:8080"), refused("127.0.0.1:8080")]),
      { code: "ECONNREFUSED" },
    );
    const adapter = failingWith(new TypeError("fetch failed", { cause: aggregate }));
    await expect(adapter.locate(1, 2)).rejects.toThrow(
      "fetch failed (cause: ECONNREFUSED; connect ECONNREFUSED ::1:8080; connect ECONNREFUSED 127.0.0.1:8080)",
    );
  });

  it("does not repeat a code the message already holds, and stops at a cause cycle", async () => {
    const looped = Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET" });
    const outer = new TypeError("fetch failed", { cause: looped });
    looped.cause = outer;
    await expect(failingWith(outer).locate(1, 2)).rejects.toThrow(
      /request failed: fetch failed \(cause: connect ECONNRESET\)$/,
    );
  });

  it("keeps the thrown error as the cause, and handles a thrown non-error", async () => {
    const thrown = new TypeError("fetch failed");
    const error = await failingWith(thrown)
      .locate(1, 2)
      .catch((caught: unknown) => caught);
    expect((error as Error).cause).toBe(thrown);
    await expect(failingWith("boom").locate(1, 2)).rejects.toThrow(/request failed: boom$/);
  });

  it("names the real cause when nothing listens at the URL", async () => {
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>(resolve => server.close(() => resolve()));
    const adapter = countingAdapter({
      retryDelaysMs: [],
      nominatimUrl: `http://127.0.0.1:${port}`,
      findCountryBoundary: fakeCountries(),
    });
    await expect(adapter.locate(1, 2)).rejects.toThrow(
      /request failed: fetch failed \(cause: .*ECONNREFUSED/,
    );
  });
});

describe("retries", () => {
  const WORLD: World = {
    reverse: { "1,2": place(10) },
    details: { 10: detailsReply([admin("R4", 4)], "ca") },
    lookup: { R4: "fr" },
  };

  const failingFirst = (path: string, failures: (() => ReturnType<Fetch>)[]) => {
    const nominatim = fakeNominatim(WORLD);
    const pending = [...failures];
    const fetch: Fetch = (url, init) => {
      nominatim.calls.push(new URL(url));
      const failure = route(new URL(url)) === path ? pending.shift() : undefined;
      if (failure) return failure();
      nominatim.calls.pop();
      return nominatim.fetch(url, init);
    };
    return { ...nominatim, fetch };
  };

  const fetchFailed = () => Promise.reject(new TypeError("fetch failed"));
  const status = (code: number) => () =>
    Promise.resolve({ status: code, text: async () => "unavailable" });

  const adapterWith = (fetch: Fetch, retryDelaysMs?: number[]) => {
    const warnings: string[] = [];
    const adapter = countingAdapter({
      nominatimUrl: BASE_URL,
      findCountryBoundary: fakeCountries({ ca: CANADA }),
      fetch,
      ...(retryDelaysMs === undefined ? {} : { retryDelaysMs }),
      warn: line => warnings.push(line),
    });
    return { adapter, warnings };
  };

  it.each(["/reverse", "/details", "/lookup"])(
    "retries a %s request after a failed fetch, HTTP 503 and HTTP 429, waiting the given delays",
    async path => {
      vi.useFakeTimers();
      const { fetch, callsTo } = failingFirst(path, [fetchFailed, status(503), status(429)]);
      const { adapter, warnings } = adapterWith(fetch, [1_000, 2_000, 4_000, 8_000]);
      let settled = false;
      const location = adapter.locate(1, 2).finally(() => (settled = true));
      await vi.advanceTimersByTimeAsync(6_999);
      expect(settled).toBe(false);
      expect(callsTo(path)).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(await location).toEqual({
        chain: [{ id: "R4", defaultLanguage: "fr" }, CANADA],
        countryCode: "ca",
      });
      expect(callsTo(path)).toHaveLength(4);
      expect(warnings).toHaveLength(4);
      expect(warnings[0]).toMatch(
        new RegExp(
          `^Nominatim GET .*${path}\\?.*: request failed: fetch failed; retry 1 of 4 in 1 s$`,
        ),
      );
      expect(warnings[1]).toMatch(/: HTTP 503: unavailable; retry 2 of 4 in 2 s$/);
      expect(warnings[2]).toMatch(/: HTTP 429: unavailable; retry 3 of 4 in 4 s$/);
      expect(warnings[3]).toMatch(
        new RegExp(`^Nominatim GET .*${path}\\?.*: answered on retry 3 of 4$`),
      );
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("retries a request that timed out", async () => {
    vi.useFakeTimers();
    const hanging = () => new Promise<never>(() => {});
    const { fetch, callsTo } = failingFirst("/reverse", [hanging]);
    const { adapter, warnings } = adapterWith(fetch, [1_000]);
    const location = adapter.locate(1, 2);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1_000);
    expect((await location).countryCode).toBe("ca");
    expect(callsTo("/reverse")).toHaveLength(2);
    expect(warnings[0]).toMatch(/\(timed out\); retry 1 of 1 in 1 s$/);
  });

  it("gives up after the last retry with a NominatimUnavailableError", async () => {
    vi.useFakeTimers();
    const { fetch, callsTo } = failingFirst("/reverse", Array(3).fill(status(502)));
    const { adapter, warnings } = adapterWith(fetch, [1_000, 2_000]);
    const failure = adapter.locate(1, 2).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3_000);
    const error = await failure;
    expect(error).toBeInstanceOf(NominatimUnavailableError);
    expect((error as Error).message).toMatch(
      /^Nominatim GET .*\/reverse\?.*: HTTP 502: unavailable \(still failing after 2 retries over 3 s\)$/,
    );
    expect(callsTo("/reverse")).toHaveLength(3);
    expect(warnings).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts the time spent on timed-out requests in the time it gives up after", async () => {
    vi.useFakeTimers();
    const hanging = () => new Promise<never>(() => {});
    const { fetch } = failingFirst("/reverse", [hanging, hanging]);
    const { adapter } = adapterWith(fetch, [1_000]);
    const failure = adapter.locate(1, 2).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2 * REQUEST_TIMEOUT_MS + 1_000);
    expect(((await failure) as Error).message).toMatch(
      /\(timed out\) \(still failing after 1 retry over 2 min 1 s\)$/,
    );
  });

  it("keeps a failed fetch's error as the cause when it gives up", async () => {
    const thrown = new TypeError("fetch failed");
    const { adapter } = adapterWith(() => Promise.reject(thrown), []);
    const error = await adapter.locate(1, 2).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NominatimUnavailableError);
    expect((error as Error).message).toMatch(/: request failed: fetch failed$/);
    expect((error as Error).cause).toBe(thrown);
  });

  it("retries for five minutes by default, eleven requests in all", async () => {
    vi.useFakeTimers();
    expect(RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0)).toBe(300_000);
    const { fetch, callsTo } = failingFirst("/reverse", Array(20).fill(fetchFailed));
    const { adapter, warnings } = adapterWith(fetch);
    let settled = false;
    const failure = adapter.locate(1, 2).catch((error: unknown) => {
      settled = true;
      return error;
    });
    await vi.advanceTimersByTimeAsync(299_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await failure).toBeInstanceOf(NominatimUnavailableError);
    expect(((await failure) as Error).message).toMatch(
      /\(still failing after 10 retries over 5 min\)$/,
    );
    expect(callsTo("/reverse")).toHaveLength(11);
    expect(warnings.at(-1)).toMatch(/; retry 10 of 10 in 1 min$/);
  });

  const withCode = (message: string, code: string) => Object.assign(new Error(message), { code });

  it.each<[string, unknown]>([
    ["a blocked port", new Error("bad port")],
    ["a URL without a scheme fetch knows", new Error("unknown scheme")],
    ["a URL that does not parse", withCode("Invalid URL", "ERR_INVALID_URL")],
    [
      "a self-signed certificate",
      withCode("self-signed certificate", "DEPTH_ZERO_SELF_SIGNED_CERT"),
    ],
    ["a certificate chain with a self-signed root", withCode("x", "SELF_SIGNED_CERT_IN_CHAIN")],
    ["an expired certificate", withCode("certificate has expired", "CERT_HAS_EXPIRED")],
    [
      "an unknown issuer",
      withCode("unable to get local issuer", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"),
    ],
    [
      "a host name mismatch",
      withCode("Hostname/IP does not match", "ERR_TLS_CERT_ALTNAME_INVALID"),
    ],
    ["https to an http port", withCode("packet length too long", "ERR_SSL_PACKET_LENGTH_TOO_LONG")],
    [
      "a certificate error inside an AggregateError",
      new AggregateError([withCode("certificate has expired", "CERT_HAS_EXPIRED")]),
    ],
  ])("never retries a failed fetch caused by %s, and keeps the cause", async (_, cause) => {
    const thrown = new TypeError("fetch failed", { cause });
    const { fetch, callsTo } = failingFirst("/reverse", [() => Promise.reject(thrown)]);
    const { adapter, warnings } = adapterWith(fetch, [1_000]);
    const error = await adapter.locate(1, 2).catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(NominatimUnavailableError);
    expect((error as Error).message).toMatch(
      /^Nominatim GET .*\/reverse\?.*: request failed: fetch failed \(cause: /,
    );
    expect((error as Error).cause).toBe(thrown);
    expect(callsTo("/reverse")).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it("fails at once, without retrying, when the real fetch refuses the port", async () => {
    const warnings: string[] = [];
    const adapter = countingAdapter({
      nominatimUrl: "http://127.0.0.1:6000",
      findCountryBoundary: fakeCountries(),
      retryDelaysMs: [60_000],
      warn: line => warnings.push(line),
    });
    const error = await adapter.locate(1, 2).catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(NominatimUnavailableError);
    expect((error as Error).message).toMatch(/request failed: fetch failed \(cause: bad port\)$/);
    expect(warnings).toEqual([]);
  });

  it("still retries a failed fetch whose cause has an unrelated code", async () => {
    vi.useFakeTimers();
    const reset = new TypeError("fetch failed", {
      cause: withCode("read ECONNRESET", "ECONNRESET"),
    });
    const { fetch, callsTo } = failingFirst("/reverse", [() => Promise.reject(reset)]);
    const { adapter, warnings } = adapterWith(fetch, [1_000]);
    const location = adapter.locate(1, 2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await location).countryCode).toBe("ca");
    expect(callsTo("/reverse")).toHaveLength(2);
    expect(warnings).toHaveLength(2);
  });

  it.each<[string, () => ReturnType<Fetch>, RegExp]>([
    ["HTTP 400", status(400), /HTTP 400/],
    ["HTTP 404", status(404), /HTTP 404/],
    [
      "a reply that is not JSON",
      () => Promise.resolve({ status: 200, text: async () => "<x/>" }),
      /not valid JSON/,
    ],
    [
      "a reply of the wrong shape",
      () => Promise.resolve({ status: 200, text: async () => "[]" }),
      /not a JSON object/,
    ],
  ])("never retries %s", async (_, reply, message) => {
    const { fetch, callsTo } = failingFirst("/reverse", [reply]);
    const { adapter, warnings } = adapterWith(fetch, [1_000]);
    const error = await adapter.locate(1, 2).catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(message);
    expect(error).not.toBeInstanceOf(NominatimUnavailableError);
    expect(callsTo("/reverse")).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  describe("a stop signal", () => {
    const stopReason = new Error("Stopped by SIGINT");

    it.each(["/reverse", "/details", "/lookup"])(
      "ends the wait before a %s retry at once with the signal's reason, and sends no more requests",
      async path => {
        vi.useFakeTimers();
        const { fetch, callsTo } = failingFirst(path, [status(503)]);
        const { adapter, warnings } = adapterWith(fetch, [60_000]);
        const stop = new AbortController();
        const failure = adapter.locate(1, 2, stop.signal).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(warnings).toHaveLength(1);
        stop.abort(stopReason);
        expect(await failure).toBe(stopReason);
        expect(callsTo(path)).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it("ends a request that has not answered at once, and aborts its fetch", async () => {
      vi.useFakeTimers();
      const signals: AbortSignal[] = [];
      const hanging: Fetch = (_, init) => {
        signals.push(init.signal);
        return new Promise<never>(() => {});
      };
      const { adapter, warnings } = adapterWith(hanging, [1_000]);
      const stop = new AbortController();
      const failure = adapter.locate(1, 2, stop.signal).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      stop.abort(stopReason);
      expect(await failure).toBe(stopReason);
      expect(signals.map(signal => signal.aborted)).toEqual([true]);
      expect(warnings).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("sends no request once the signal is aborted", async () => {
      const { fetch, calls } = fakeNominatim(WORLD);
      const { adapter } = adapterWith(fetch);
      const stop = new AbortController();
      stop.abort(stopReason);
      await expect(adapter.locate(1, 2, stop.signal)).rejects.toBe(stopReason);
      expect(calls).toEqual([]);
    });

    it("changes nothing while it is not aborted", async () => {
      const { fetch } = fakeNominatim(WORLD);
      const { adapter } = adapterWith(fetch);
      expect(await adapter.locate(1, 2, new AbortController().signal)).toEqual({
        chain: [{ id: "R4", defaultLanguage: "fr" }, CANADA],
        countryCode: "ca",
      });
    });
  });
});

describe("the no-data reply", () => {
  it("gives an empty chain and no country code, and asks nothing else", async () => {
    const { adapter, calls, findCountryBoundary } = setUp({
      reverse: { "1,2": ok({ error: "Unable to geocode" }) },
    });
    const location = await adapter.locate(1, 2);
    expect(location).toStrictEqual({ chain: [] });
    expect(calls.map(call => call.pathname)).toEqual(["/reverse"]);
    expect(findCountryBoundary).not.toHaveBeenCalled();
    expect(adapter.ignoredEntryCounts()).toEqual({});
  });

  it.each([
    ["the no-data body with HTTP 503", { status: 503, body: { error: "Unable to geocode" } }],
    ["the no-data body with HTTP 429", { status: 429, body: { error: "Unable to geocode" } }],
    ["another error text with HTTP 200", { body: { error: "Service unavailable" } }],
    ["another error text with HTTP 503", { status: 503, body: { error: "Service unavailable" } }],
    ["an HTML page with HTTP 502", { status: 502, raw: "<html><body>Bad Gateway</body></html>" }],
    ["the no-data text with different case", { body: { error: "unable to geocode" } }],
    ["an empty error text", { body: { error: "" } }],
  ])("is only the exact reply: %s throws", async (_name, reply) => {
    const { adapter } = setUp({ reverse: { "1,2": reply as Served } });
    await expect(adapter.locate(1, 2)).rejects.toThrow(
      /Nominatim GET http:\/\/nominatim\.test\/reverse\?/,
    );
  });
});

describe("an error object in /reverse", () => {
  it.each([200, 400])("throws with its code and message when served with HTTP %i", async status => {
    const { adapter, callsTo } = setUp({
      reverse: {
        "1,2": {
          status,
          body: { error: { code: 400, message: "Parameter 'lat' must be a number." } },
        },
      },
    });
    const failure = adapter.locate(1, 2);
    await expect(failure).rejects.toThrow(/^Nominatim GET http:\/\/nominatim\.test\/reverse\?/);
    await expect(failure).rejects.toThrow("error code 400: Parameter 'lat' must be a number.");
    expect(callsTo("/details")).toHaveLength(0);
    expect(callsTo("/lookup")).toHaveLength(0);
  });
});

describe("the country code", () => {
  it("is read from /details, trimmed and lower-cased", async () => {
    const { adapter } = setUp(
      { reverse: { "1,2": place(10) }, details: { 10: detailsReply([], " PL ") } },
      fakeCountries({ pl: { id: "R49715" } }),
    );
    expect((await adapter.locate(1, 2)).countryCode).toBe("pl");
  });

  it("is returned when an admin_level 2 entry with an ID is in the chain", async () => {
    const { adapter, findCountryBoundary } = setUp({
      reverse: { "1,2": place(10) },
      details: { 10: detailsReply([admin("R4", 4), admin("R49715", 2)], "PL") },
      lookup: { R4: null, R49715: "pl" },
    });
    const location = await adapter.locate(1, 2);
    expect(location.countryCode).toBe("pl");
    expect(findCountryBoundary).not.toHaveBeenCalled();
  });

  it("is returned when findCountryBoundary finds nothing", async () => {
    const { adapter, findCountryBoundary } = setUp({
      reverse: { "1,2": place(10) },
      details: { 10: detailsReply([admin("R4", 4)], "PL") },
      lookup: { R4: null },
    });
    const location = await adapter.locate(1, 2);
    expect(location).toStrictEqual({ chain: [{ id: "R4" }], countryCode: "pl" });
    expect(findCountryBoundary).toHaveBeenCalledWith("pl");
  });

  it.each([
    ["missing", undefined],
    ["blank", "  "],
    ["not text", 12],
  ])("is left out when it is %s", async (_name, code) => {
    const { adapter } = setUp({
      reverse: { "1,2": place(10) },
      details: { 10: detailsReply([admin("R4", 4)], code) },
      lookup: { R4: null },
    });
    const location = await adapter.locate(1, 2);
    expect(location).toStrictEqual({ chain: [{ id: "R4" }] });
    expect("countryCode" in location).toBe(false);
  });

  it("comes from the cache for a second feature with the same place_id", async () => {
    const { adapter, callsTo } = setUp({
      reverse: { "1,2": place(10), "3,4": place(10) },
      details: { 10: detailsReply([], "PL") },
    });
    expect((await adapter.locate(1, 2)).countryCode).toBe("pl");
    expect((await adapter.locate(3, 4)).countryCode).toBe("pl");
    expect(callsTo("/details")).toHaveLength(1);
  });
});

describe("isaddress", () => {
  const world: World = {
    reverse: { "1,2": place(10) },
    details: {
      10: detailsReply(
        [
          admin("R100", 6, { isaddress: false }),
          admin("R200", 6),
          admin(undefined, 7, { isaddress: false }),
          admin("R300", 4),
        ],
        "ca",
      ),
    },
    lookup: { R100: "en", R200: null, R300: "fr" },
  };

  it("keeps only the selected entries, never looks up the unselected ones, and doesn't count them", async () => {
    const { adapter, lookedUpIds } = setUp(world, fakeCountries({ ca: { id: "R1428125" } }));
    const location = await adapter.locate(1, 2);
    expect(location.chain).toStrictEqual([
      { id: "R200" },
      { id: "R300", defaultLanguage: "fr" },
      { id: "R1428125" },
    ]);
    expect(lookedUpIds()).not.toContain("R100");
    expect(findChainDefaultLanguage(location.chain)).toBe("fr");
    expect(adapter.ignoredEntryCounts()).toEqual({});
  });

  it("doesn't let an unselected admin_level 2 entry with an ID stop the country step", async () => {
    const { adapter, findCountryBoundary } = setUp(
      {
        reverse: { "1,2": place(10) },
        details: {
          10: detailsReply([admin("R200", 6), admin("R999", 2, { isaddress: false })], "ca"),
        },
        lookup: { R200: null, R999: "en" },
      },
      fakeCountries({ ca: CANADA }),
    );
    const location = await adapter.locate(1, 2);
    expect(findCountryBoundary).toHaveBeenCalledWith("ca");
    expect(location.chain).toStrictEqual([{ id: "R200" }, CANADA]);
  });

  it.each([
    ["missing", undefined],
    ["text", "true"],
    ["a number", 1],
  ])(
    "treats an entry whose isaddress is %s as a wrong-shaped /details reply",
    async (_name, value) => {
      const { adapter } = setUp({
        reverse: { "1,2": place(10) },
        details: {
          10: detailsReply([admin("R4", 4), { ...countryEntry, isaddress: value }], "ca"),
        },
      });
      await expect(adapter.locate(1, 2)).rejects.toThrow(/\/details\?.*isaddress/);
    },
  );
});

describe("the synthetic country result", () => {
  const synthetic = (address: Entry) =>
    ok({
      licence: "Data © OpenStreetMap contributors",
      lat: "61.2481217",
      lon: "-94.3924349",
      category: "place",
      type: "country",
      place_rank: 4,
      importance: 0.35,
      addresstype: "country",
      name: "Canada",
      display_name: "Canada",
      address,
      boundingbox: ["41.6", "83.3", "-141.0", "-52.3"],
    });

  it("skips /details and runs the country step with its code", async () => {
    const { adapter, callsTo, findCountryBoundary } = setUp(
      { reverse: { "1,2": synthetic({ country: "Canada", country_code: "CA" }) } },
      fakeCountries({ ca: CANADA }),
    );
    const location = await adapter.locate(1, 2);
    expect(location).toStrictEqual({ chain: [CANADA], countryCode: "ca" });
    expect(callsTo("/details")).toHaveLength(0);
    expect(findCountryBoundary).toHaveBeenCalledWith("ca");
  });

  it("treats null place_id, osm_type and osm_id as absent", async () => {
    const reply = synthetic({ country_code: "ca" }) as { body: Entry };
    const { adapter } = setUp(
      { reverse: { "1,2": ok({ ...reply.body, place_id: null, osm_type: null, osm_id: null }) } },
      fakeCountries({ ca: CANADA }),
    );
    expect(await adapter.locate(1, 2)).toStrictEqual({ chain: [CANADA], countryCode: "ca" });
  });

  it("without a country code gives no country item and is counted under country", async () => {
    const { adapter, findCountryBoundary } = setUp({
      reverse: { "1,2": synthetic({ country: "Canada" }) },
    });
    expect(await adapter.locate(1, 2)).toStrictEqual({ chain: [] });
    expect(findCountryBoundary).not.toHaveBeenCalled();
    expect(adapter.ignoredEntryCounts()).toEqual({ country: 1 });
  });

  it.each([
    ["a boundary", { category: "boundary", type: "administrative" }],
    ["a place of another type", { category: "place", type: "state" }],
    ["a country with an osm_type", { category: "place", type: "country", osm_type: "relation" }],
    ["a country with an osm_id", { category: "place", type: "country", osm_id: 1428125 }],
    ["an empty object", {}],
  ])("doesn't cover a reply without place_id that is %s", async (_name, body) => {
    const { adapter } = setUp({
      reverse: { "1,2": ok({ ...body, address: { country_code: "ca" } }) },
    });
    await expect(adapter.locate(1, 2)).rejects.toThrow(/\/reverse\?.*no place_id/);
  });
});

describe("filtering and ordering the address list", () => {
  it("keeps only valid administrative entries, largest admin_level first, stable", async () => {
    const { adapter, lookedUpIds } = setUp(
      {
        reverse: { "1,2": place(10) },
        details: {
          10: detailsReply(
            [
              admin("R10", 4),
              admin("W40", "8"),
              {
                class: "place",
                type: "neighbourhood",
                osm_type: "N",
                osm_id: 5,
                admin_level: 15,
                rank_address: 24,
                isaddress: true,
              },
              admin("R30", 6, { osm_type: "relation" }),
              admin("R60", 9, { type: "postal_code" }),
              admin(undefined, 7),
              admin("R50", 8),
              admin("R20", 10),
              countryEntry,
            ],
            "ca",
          ),
        },
        lookup: { R10: null, W40: null, R30: null, R50: null, R20: null },
      },
      fakeCountries({ ca: CANADA }),
    );
    const location = await adapter.locate(1, 2);
    expect(location.chain).toStrictEqual([
      { id: "R20" },
      { id: "W40" },
      { id: "R50" },
      { id: "R30" },
      { id: "R10" },
      CANADA,
    ]);
    expect(lookedUpIds().sort()).toEqual(["R10", "R20", "R30", "R50", "W40"]);
    expect(adapter.ignoredEntryCounts()).toEqual({ "7": 1 });
  });

  it("throws when an entry has an osm_id but an unusable osm_type", async () => {
    const { adapter } = setUp({
      reverse: { "1,2": place(10) },
      details: { 10: detailsReply([admin("R10", 4, { osm_type: "area" })], "ca") },
    });
    await expect(adapter.locate(1, 2)).rejects.toThrow(/\/details\?.*osm_type "area"/);
  });
});

describe("country entries and the counts", () => {
  it("drops the place/country entry and an admin_level 2 entry without ID, uncounted", async () => {
    const { adapter } = setUp(
      {
        reverse: { "1,2": place(10) },
        details: {
          10: detailsReply(
            [admin("R10", 6), admin("R20", 4), admin(undefined, 2), countryEntry],
            "ca",
          ),
        },
        lookup: { R10: null, R20: "fr" },
      },
      fakeCountries({ ca: CANADA }),
    );
    const location = await adapter.locate(1, 2);
    expect(location.chain).toStrictEqual([
      { id: "R10" },
      { id: "R20", defaultLanguage: "fr" },
      CANADA,
    ]);
    expect(adapter.ignoredEntryCounts()).toEqual({});
  });

  it("looks up an admin_level 2 entry with an ID like any other boundary and skips the country step", async () => {
    const { adapter, findCountryBoundary, lookedUpIds } = setUp({
      reverse: { "1,2": place(10) },
      details: { 10: detailsReply([admin("R2000", "2"), admin("R10", 6), countryEntry], "ca") },
      lookup: { R10: null, R2000: "en" },
    });
    const location = await adapter.locate(1, 2);
    expect(location.chain).toStrictEqual([{ id: "R10" }, { id: "R2000", defaultLanguage: "en" }]);
    expect(lookedUpIds()).toContain("R2000");
    expect(findCountryBoundary).not.toHaveBeenCalled();
    expect(adapter.ignoredEntryCounts()).toEqual({});
  });

  it.each([
    ["missing", undefined],
    ["not a number", "abc"],
    ["null", null],
  ])(
    "counts an administrative entry whose admin_level is %s under unknown",
    async (_name, level) => {
      const { adapter } = setUp(
        {
          reverse: { "1,2": place(10) },
          details: { 10: detailsReply([admin("R10", level), admin("R20", 4)], "ca") },
          lookup: { R20: null },
        },
        fakeCountries({ ca: CANADA }),
      );
      expect((await adapter.locate(1, 2)).chain).toStrictEqual([{ id: "R20" }, CANADA]);
      expect(adapter.ignoredEntryCounts()).toEqual({ unknown: 1 });
    },
  );

  it("adds the counts up across features", async () => {
    const { adapter } = setUp(
      {
        reverse: { "1,2": place(10), "3,4": place(11) },
        details: {
          10: detailsReply([admin(undefined, 6), admin(undefined, "abc"), admin("R4", 4)], "ca"),
          11: detailsReply([admin(undefined, "6"), admin(undefined, 8), admin("R4", 4)]),
        },
        lookup: { R4: null },
      },
      fakeCountries({ ca: CANADA }),
    );
    await adapter.locate(1, 2);
    await adapter.locate(3, 4);
    expect(adapter.ignoredEntryCounts()).toEqual({ "6": 2, "8": 1, unknown: 1, country: 1 });
  });

  it("returns a copy of the counts", async () => {
    const { adapter } = setUp({ reverse: { "1,2": place(10) }, details: { 10: detailsReply([]) } });
    await adapter.locate(1, 2);
    const counts = adapter.ignoredEntryCounts();
    counts.country = 99;
    expect(adapter.ignoredEntryCounts()).toEqual({ country: 1 });
  });
});

describe("the country step", () => {
  const caWorld: World = {
    reverse: { "1,2": place(10) },
    details: { 10: detailsReply([admin("R10", 6), admin("R61549", 4)], "ca") },
    lookup: { R10: null, R61549: "fr", R1428125: "de" },
  };

  it("asks findCountryBoundary once and never asks Nominatim for the country", async () => {
    const { adapter, findCountryBoundary, callsTo, lookedUpIds } = setUp(
      caWorld,
      fakeCountries({ ca: CANADA }),
    );
    const location = await adapter.locate(1, 2);
    expect(findCountryBoundary).toHaveBeenCalledTimes(1);
    expect(findCountryBoundary).toHaveBeenCalledWith("ca");
    expect(callsTo("/reverse")).toHaveLength(1);
    expect(location.chain).toStrictEqual([
      { id: "R10" },
      { id: "R61549", defaultLanguage: "fr" },
      { id: "R1428125", defaultLanguage: "en" },
    ]);
    expect(lookedUpIds()).not.toContain("R1428125");
  });

  it("leaves out defaultLanguage when the country relation has none", async () => {
    const { adapter, lookedUpIds } = setUp(caWorld, fakeCountries({ ca: { id: "R1428125" } }));
    const location = await adapter.locate(1, 2);
    expect(location.chain.at(-1)).toStrictEqual({ id: "R1428125" });
    expect(lookedUpIds()).not.toContain("R1428125");
  });

  it("makes no call and counts the feature when there is no country code", async () => {
    for (const code of [undefined, "", " "]) {
      const { adapter, findCountryBoundary } = setUp({
        reverse: { "1,2": place(10) },
        details: { 10: detailsReply([admin("R10", 6)], code) },
        lookup: { R10: null },
      });
      await adapter.locate(1, 2);
      expect(findCountryBoundary).not.toHaveBeenCalled();
      expect(adapter.ignoredEntryCounts()).toEqual({ country: 1 });
    }
  });

  it("makes no call and doesn't count the feature when the chain has an admin_level 2 boundary", async () => {
    const { adapter, findCountryBoundary } = setUp({
      reverse: { "1,2": place(10) },
      details: { 10: detailsReply([admin("R10", 6), admin("R2", 2)], "ca") },
      lookup: { R10: null, R2: null },
    });
    await adapter.locate(1, 2);
    expect(findCountryBoundary).not.toHaveBeenCalled();
    expect(adapter.ignoredEntryCounts()).toEqual({});
  });

  it("rejects with findCountryBoundary's error, caches nothing and doesn't count", async () => {
    const failure = new Error("database is down");
    const findCountryBoundary = vi
      .fn<(code: string) => Promise<CountryBoundary | undefined>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(CANADA);
    const { adapter } = setUp(caWorld, findCountryBoundary);
    await expect(adapter.locate(1, 2)).rejects.toBe(failure);
    expect(adapter.ignoredEntryCounts()).toEqual({});
    expect((await adapter.locate(1, 2)).chain.at(-1)).toStrictEqual(CANADA);
    expect(findCountryBoundary).toHaveBeenCalledTimes(2);
  });
});

describe("the country cache", () => {
  const world: World = {
    reverse: { "1,2": place(10), "3,4": place(11), "5,6": place(12), "7,8": place(13) },
    details: {
      10: detailsReply([], "ca"),
      11: detailsReply([], "ca"),
      12: detailsReply([], "de"),
      13: detailsReply([], "ca"),
    },
  };

  it("asks once per country code when the boundary is found", async () => {
    const { adapter, findCountryBoundary } = setUp(
      world,
      fakeCountries({ ca: CANADA, de: { id: "R51477", defaultLanguage: "de" } }),
    );
    await adapter.locate(1, 2);
    await adapter.locate(3, 4);
    expect(findCountryBoundary).toHaveBeenCalledTimes(1);
    expect((await adapter.locate(5, 6)).chain).toStrictEqual([
      { id: "R51477", defaultLanguage: "de" },
    ]);
    expect(findCountryBoundary).toHaveBeenCalledTimes(2);
    expect(findCountryBoundary).toHaveBeenLastCalledWith("de");
    expect(adapter.ignoredEntryCounts()).toEqual({});
  });

  it("asks once per country code when the boundary is not found, and counts every feature", async () => {
    const { adapter, findCountryBoundary } = setUp(world, fakeCountries({}));
    expect(await adapter.locate(1, 2)).toStrictEqual({ chain: [], countryCode: "ca" });
    expect(adapter.ignoredEntryCounts()).toEqual({ country: 1 });
    expect(await adapter.locate(7, 8)).toStrictEqual({ chain: [], countryCode: "ca" });
    expect(findCountryBoundary).toHaveBeenCalledTimes(1);
    expect(adapter.ignoredEntryCounts()).toEqual({ country: 2 });
  });

  it("treats null from findCountryBoundary as not found", async () => {
    const { adapter } = setUp(
      world,
      vi.fn(async () => null as unknown as undefined),
    );
    expect(await adapter.locate(1, 2)).toStrictEqual({ chain: [], countryCode: "ca" });
    expect(adapter.ignoredEntryCounts()).toEqual({ country: 1 });
  });
});

describe("order and restarts", () => {
  const world: World = {
    reverse: { "45,-73": place(100), "46,-71": place(200) },
    details: {
      100: detailsReply([admin("R1", 8), admin("R61549", 4)], "ca"),
      200: detailsReply([admin("R2", 8), admin("R61549", 4)], "CA"),
    },
    lookup: { R1: null, R2: "en", R61549: "fr" },
  };
  const A = [45, -73] as const;
  const B = [46, -71] as const;

  it("gives B the same location in any order and after a restart, without zoom=3", async () => {
    const run = async (features: (readonly [number, number])[]) => {
      const { adapter, calls } = setUp(world, fakeCountries({ ca: CANADA }));
      const locations = [];
      for (const [lat, lon] of features) locations.push(await adapter.locate(lat, lon));
      expect(calls.filter(call => call.searchParams.get("zoom") === "3")).toHaveLength(0);
      return locations;
    };
    const [, bAfterA] = await run([A, B]);
    const [bAlone] = await run([B]);
    const [bFirst] = await run([B, A]);
    expect(bAfterA).toStrictEqual({
      chain: [{ id: "R2", defaultLanguage: "en" }, { id: "R61549", defaultLanguage: "fr" }, CANADA],
      countryCode: "ca",
    });
    expect(bAlone).toStrictEqual(bAfterA);
    expect(bFirst).toStrictEqual(bAfterA);
  });
});

describe("the default_language cache", () => {
  it("looks up only boundaries not seen before, in one call per feature", async () => {
    const { adapter, callsTo, lookedUpIds } = setUp(
      {
        reverse: { "1,2": place(10), "3,4": place(11), "5,6": place(12) },
        details: {
          10: detailsReply([admin("R100", 8), admin("R61549", 4)], "ca"),
          11: detailsReply([admin("R100", 8), admin("R61549", 4)], "ca"),
          12: detailsReply([admin("R300", 10), admin("R100", 8), admin("R61549", 4)], "ca"),
        },
        lookup: { R100: null, R300: "en", R61549: "fr" },
      },
      fakeCountries({ ca: CANADA }),
    );
    await adapter.locate(1, 2);
    expect(lookedUpIds().sort()).toEqual(["R100", "R61549"]);
    await adapter.locate(3, 4);
    expect(callsTo("/lookup")).toHaveLength(1);
    const third = await adapter.locate(5, 6);
    expect(callsTo("/lookup")).toHaveLength(2);
    expect(callsTo("/lookup")[1].searchParams.get("osm_ids")).toBe("R300");
    expect(third.chain).toStrictEqual([
      { id: "R300", defaultLanguage: "en" },
      { id: "R100" },
      { id: "R61549", defaultLanguage: "fr" },
      CANADA,
    ]);
  });

  it("caches a boundary with no /lookup result as having none", async () => {
    const { adapter, callsTo } = setUp(
      {
        reverse: { "1,2": place(10), "3,4": place(11) },
        details: {
          10: detailsReply([admin("R7", 8)], "ca"),
          11: detailsReply([admin("R7", 8)], "ca"),
        },
        lookup: {},
      },
      fakeCountries({ ca: CANADA }),
    );
    expect((await adapter.locate(1, 2)).chain).toStrictEqual([{ id: "R7" }, CANADA]);
    await adapter.locate(3, 4);
    expect(callsTo("/lookup")).toHaveLength(1);
  });

  it("passes a blank default_language on exactly as found", async () => {
    const { adapter } = setUp(
      {
        reverse: { "1,2": place(10) },
        details: { 10: detailsReply([admin("R7", 8), admin("R61549", 4)], "ca") },
        lookup: { R7: " ", R61549: "fr;en" },
      },
      fakeCountries({ ca: CANADA }),
    );
    expect((await adapter.locate(1, 2)).chain).toStrictEqual([
      { id: "R7", defaultLanguage: " " },
      { id: "R61549", defaultLanguage: "fr;en" },
      CANADA,
    ]);
  });

  it("matches /lookup results by type and ID, not position, with the type spelled out", async () => {
    const { adapter, callsTo } = setUp(
      {
        reverse: { "1,2": place(10) },
        details: { 10: detailsReply([admin("N5", 10), admin("W6", 8), admin("R7", 6)], "ca") },
        lookup: { N5: "a", W6: "b", R7: "c" },
      },
      fakeCountries({ ca: CANADA }),
    );
    expect((await adapter.locate(1, 2)).chain).toStrictEqual([
      { id: "N5", defaultLanguage: "a" },
      { id: "W6", defaultLanguage: "b" },
      { id: "R7", defaultLanguage: "c" },
      CANADA,
    ]);
    expect(callsTo("/lookup")[0].searchParams.get("osm_ids")).toBe("N5,W6,R7");
  });

  it("splits more than 50 uncached IDs into several calls", async () => {
    const entries = Array.from({ length: 60 }, (_, index) => admin(`R${index + 1}`, 6));
    const { adapter, callsTo } = setUp(
      {
        reverse: { "1,2": place(10) },
        details: { 10: detailsReply(entries, "ca") },
        lookup: { R60: "fr" },
      },
      fakeCountries({ ca: CANADA }),
    );
    const location = await adapter.locate(1, 2);
    const batches = callsTo("/lookup").map(call => call.searchParams.get("osm_ids")!.split(","));
    expect(batches.map(batch => batch.length)).toEqual([50, 10]);
    expect(location.chain[59]).toStrictEqual({ id: "R60", defaultLanguage: "fr" });
  });
});

describe("readDataDate", () => {
  it("asks /status with format=json and returns data_updated as given", async () => {
    const { adapter, calls } = setUp({
      status: ok({
        status: 0,
        message: "OK",
        data_updated: "2026-12-04T21:19:52+00:00",
        software_version: "5.3.3",
      }),
    });
    expect(await adapter.readDataDate()).toBe("2026-12-04T21:19:52+00:00");
    expect(calls.map(call => call.href)).toEqual([`${BASE_URL}/status?format=json`]);
  });

  it.each<[string, Served, RegExp]>([
    [
      "a status other than 0",
      ok({ status: 700, message: "Database connection failed" }),
      /: Nominatim reports status 700: Database connection failed$/,
    ],
    [
      "no data_updated",
      ok({ status: 0, message: "OK" }),
      /: the reply has no data_updated: \{"status":0,"message":"OK"\}$/,
    ],
    [
      "a blank data_updated",
      ok({ status: 0, message: "OK", data_updated: " " }),
      /: the reply has no data_updated: /,
    ],
    ["a reply that is not an object", ok([]), /: the reply is not a JSON object$/],
  ])("fails on %s", async (_, reply, message) => {
    const { adapter } = setUp({ status: reply });
    const error = await adapter.readDataDate().then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
    expect(error).not.toBeInstanceOf(NominatimUnavailableError);
    expect(error?.message).toMatch(/^Nominatim GET http:\/\/nominatim\.test\/status\?format=json/);
    expect(error?.message).toMatch(message);
  });

  it("is retried like any other request", async () => {
    let failures = 1;
    const replies: Fetch = async () =>
      failures-- > 0
        ? served({ status: 500, body: { status: 700, message: "Database connection failed" } })
        : served(ok({ status: 0, message: "OK", data_updated: "2026-12-04T21:19:52+00:00" }));
    const warnings: string[] = [];
    const adapter = countingAdapter({
      nominatimUrl: BASE_URL,
      findCountryBoundary: fakeCountries(),
      fetch: replies,
      retryDelaysMs: [0],
      warn: line => warnings.push(line),
    });
    expect(await adapter.readDataDate()).toBe("2026-12-04T21:19:52+00:00");
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/\/status\?format=json: HTTP 500: .*; retry 1 of 1 in 0 s$/);
  });
});

describe("findDefaultLanguages", () => {
  it("returns what /lookup gives for the IDs it knows, null for none, and leaves out the rest", async () => {
    const { adapter, callsTo } = setUp({ lookup: { R61549: "fr", R7: null } });
    const found = await adapter.findDefaultLanguages(["R61549", "R7", "R8"]);
    expect(found).toStrictEqual(
      new Map<string, string | null>([
        ["R7", null],
        ["R61549", "fr"],
      ]),
    );
    expect(callsTo("/lookup")[0].searchParams.get("osm_ids")).toBe("R61549,R7,R8");
    expect(callsTo("/lookup")[0].searchParams.get("extratags")).toBe("1");
  });

  it("does not fill the default_language cache", async () => {
    const { adapter, callsTo } = setUp(
      {
        reverse: { "1,2": place(10) },
        details: { 10: detailsReply([admin("R61549", 4)], "ca") },
        lookup: { R61549: "fr" },
      },
      fakeCountries({ ca: CANADA }),
    );
    await adapter.findDefaultLanguages(["R61549"]);
    await adapter.locate(1, 2);
    expect(callsTo("/lookup")).toHaveLength(2);
  });

  it("asks nothing for no IDs", async () => {
    const { adapter, calls } = setUp({});
    expect(await adapter.findDefaultLanguages([])).toStrictEqual(new Map());
    expect(calls).toEqual([]);
  });
});

describe("wrong replies", () => {
  const fullWorld = (overrides: World): World => ({
    reverse: { "1,2": place(10) },
    details: { 10: detailsReply([admin("R4", 4)], "ca") },
    lookup: { R4: "fr" },
    ...overrides,
  });

  const cases: [string, World, RegExp][] = [
    [
      "/reverse HTTP 500 without error",
      fullWorld({ reverse: { "1,2": { status: 500, raw: "oops" } } }),
      /\/reverse\?.*HTTP 500.*oops/,
    ],
    [
      "/reverse HTTP 500 with error",
      fullWorld({
        reverse: { "1,2": { status: 500, body: { error: { code: 500, message: "Internal" } } } },
      }),
      /\/reverse\?.*HTTP 500.*Internal/,
    ],
    [
      "/reverse HTTP 201 with a normal body",
      fullWorld({ reverse: { "1,2": { status: 201, body: { place_id: 10 } } } }),
      /\/reverse\?.*HTTP 201/,
    ],
    [
      "/details HTTP 500 without error",
      fullWorld({ details: { 10: { status: 500, raw: "oops" } } }),
      /\/details\?.*HTTP 500/,
    ],
    [
      "/details HTTP 404 with error",
      fullWorld({
        details: { 10: { status: 404, body: { error: { code: 404, message: "No place" } } } },
      }),
      /\/details\?.*HTTP 404.*No place/,
    ],
    [
      "/lookup HTTP 500 without error",
      fullWorld({ lookupReply: { status: 500, raw: "oops" } }),
      /\/lookup\?.*HTTP 500/,
    ],
    [
      "/lookup HTTP 400 with error",
      fullWorld({
        lookupReply: { status: 400, body: { error: { code: 400, message: "Bad ids" } } },
      }),
      /\/lookup\?.*HTTP 400.*Bad ids/,
    ],
    [
      "/reverse invalid JSON",
      fullWorld({ reverse: { "1,2": { raw: "{not json" } } }),
      /\/reverse\?.*not valid JSON/,
    ],
    [
      "/details invalid JSON",
      fullWorld({ details: { 10: { raw: "<xml/>" } } }),
      /\/details\?.*not valid JSON/,
    ],
    [
      "/lookup invalid JSON",
      fullWorld({ lookupReply: { raw: "<searchresults/>" } }),
      /\/lookup\?.*not valid JSON/,
    ],
    [
      "/reverse an array",
      fullWorld({ reverse: { "1,2": ok([]) } }),
      /\/reverse\?.*not a JSON object/,
    ],
    [
      "/reverse no place_id",
      fullWorld({ reverse: { "1,2": ok({ osm_type: "node", osm_id: 1 }) } }),
      /\/reverse\?.*no place_id/,
    ],
    [
      "/details no address list",
      fullWorld({ details: { 10: ok({ place_id: 10, country_code: "ca" }) } }),
      /\/details\?.*no address list/,
    ],
    [
      "/details address not a list",
      fullWorld({ details: { 10: ok({ place_id: 10, address: {} }) } }),
      /\/details\?.*no address list/,
    ],
    [
      "/details an address entry that isn't an object",
      fullWorld({ details: { 10: ok({ address: ["x"] }) } }),
      /\/details\?.*isaddress/,
    ],
    [
      "/details error field with HTTP 200",
      fullWorld({ details: { 10: ok({ error: { code: 404, message: "Gone" }, address: [] }) } }),
      /\/details\?.*404.*Gone/,
    ],
    [
      "/lookup not an array",
      fullWorld({ lookupReply: ok({ results: [] }) }),
      /\/lookup\?.*not a JSON array/,
    ],
    [
      "/lookup error field with HTTP 200",
      fullWorld({ lookupReply: ok({ error: { code: 400, message: "Bad ids" } }) }),
      /\/lookup\?.*400.*Bad ids/,
    ],
    [
      "/lookup result without type",
      fullWorld({ lookupReply: ok([{ osm_id: 4 }]) }),
      /\/lookup\?.*result 0/,
    ],
  ];

  it.each(cases)("%s throws, naming the request", async (_name, world, message) => {
    const { adapter } = setUp(world, fakeCountries({ ca: CANADA }));
    await expect(adapter.locate(1, 2)).rejects.toThrow(message);
  });

  it("gives an empty chain for an empty address list with no country code", async () => {
    const { adapter } = setUp({ reverse: { "1,2": place(10) }, details: { 10: detailsReply([]) } });
    expect(await adapter.locate(1, 2)).toStrictEqual({ chain: [] });
  });
});

describe("request URLs", () => {
  it.each([
    [`${BASE_URL}/`, `${BASE_URL}/`],
    [`${BASE_URL}/sub//`, `${BASE_URL}/sub/`],
  ])("drops the trailing slashes of %s", async (nominatimUrl, prefix) => {
    const { adapter, calls } = setUp(
      {
        reverse: { "1,2": place(10) },
        details: { 10: detailsReply([admin("R4", 4)], "ca") },
        lookup: { R4: "fr" },
      },
      fakeCountries({}),
      nominatimUrl,
    );
    await adapter.locate(1, 2);
    expect(calls.map(call => call.pathname.split("/").pop())).toEqual([
      "reverse",
      "details",
      "lookup",
    ]);
    for (const call of calls) {
      expect(call.href.startsWith(prefix)).toBe(true);
      expect(call.href.replace(/^https?:\/\//, "")).not.toContain("//");
    }
  });

  it("makes exactly one /reverse per feature, with zoom=15 and layer=address", async () => {
    const { adapter, callsTo } = setUp({
      reverse: { "45.5017,-73.5673": place(10) },
      details: { 10: detailsReply([admin("R4", 4)], "ca") },
      lookup: { R4: "fr" },
    });
    await adapter.locate(45.5017, -73.5673);
    const reverses = callsTo("/reverse");
    expect(reverses).toHaveLength(1);
    expect(Object.fromEntries(reverses[0].searchParams)).toEqual({
      lat: "45.5017",
      lon: "-73.5673",
      zoom: "15",
      layer: "address",
      format: "jsonv2",
    });
  });

  it("asks /details with addressdetails and /lookup with extratags, both with an explicit format", async () => {
    const { adapter, callsTo } = setUp({
      reverse: { "1,2": place(10) },
      details: { 10: detailsReply([admin("R4", 4)], "ca") },
      lookup: { R4: "fr" },
    });
    await adapter.locate(1, 2);
    expect(Object.fromEntries(callsTo("/details")[0].searchParams)).toEqual({
      place_id: "10",
      addressdetails: "1",
      format: "json",
    });
    expect(Object.fromEntries(callsTo("/lookup")[0].searchParams)).toEqual({
      osm_ids: "R4",
      extratags: "1",
      format: "jsonv2",
    });
  });
});

describe("the /details cache", () => {
  const world: World = {
    reverse: { "1,2": place(10), "3,4": place(10), "5,6": place(11) },
    details: {
      10: detailsReply([admin(undefined, 6), admin("R4", 4)]),
      11: detailsReply([admin("R4", 4)], "ca"),
    },
    lookup: { R4: "fr" },
  };

  it("asks once per place_id, still counting per feature", async () => {
    const { adapter, callsTo } = setUp(world, fakeCountries({ ca: CANADA }));
    const first = await adapter.locate(1, 2);
    const second = await adapter.locate(3, 4);
    expect(callsTo("/details")).toHaveLength(1);
    expect(second).toStrictEqual(first);
    expect(adapter.ignoredEntryCounts()).toEqual({ "6": 2, country: 2 });
    await adapter.locate(5, 6);
    expect(callsTo("/details")).toHaveLength(2);
    expect(callsTo("/details")[1].searchParams.get("place_id")).toBe("11");
  });
});

describe("the ignored entries", () => {
  it("come back with each feature's location, and the adapter keeps no count of its own", async () => {
    const { adapter } = setUp(
      {
        reverse: { "1,2": place(10), "3,4": place(11), "5,6": ok({ error: "Unable to geocode" }) },
        details: {
          10: detailsReply([admin(undefined, 6), admin(undefined, 8), admin("R4", 4)]),
          11: detailsReply([admin("R4", 4)], "ca"),
        },
        lookup: { R4: "fr" },
      },
      fakeCountries({ ca: CANADA }),
    );
    expect(await adapter.locateWithEntries(1, 2)).toStrictEqual({
      location: { chain: [{ id: "R4", defaultLanguage: "fr" }] },
      ignoredEntries: ["6", "8", "country"],
    });
    expect(await adapter.locateWithEntries(3, 4)).toStrictEqual({
      location: { chain: [{ id: "R4", defaultLanguage: "fr" }, CANADA], countryCode: "ca" },
      ignoredEntries: [],
    });
    expect(await adapter.locateWithEntries(5, 6)).toStrictEqual({
      location: { chain: [] },
      ignoredEntries: [],
    });
    expect(
      Object.keys(
        createNominatimAdapter({ nominatimUrl: BASE_URL, findCountryBoundary: fakeCountries() }),
      ).sort(),
    ).toEqual(["findDefaultLanguages", "locate", "readDataDate"]);
  });
});

describe("features located at once", () => {
  const world: World = {
    reverse: { "1,2": place(10), "3,4": place(10), "5,6": place(11) },
    details: {
      10: detailsReply([admin("R4", 4), admin("R5", 6)], "ca"),
      11: detailsReply([admin("R4", 4), admin("R6", 8)], "ca"),
    },
    lookup: { R4: "fr", R5: null, R6: "en" },
  };

  it("share one /details request, one /lookup per boundary and one country query", async () => {
    const { adapter, callsTo, lookedUpIds, findCountryBoundary } = setUp(
      world,
      fakeCountries({ ca: CANADA }),
    );
    const [first, second, third] = await Promise.all([
      adapter.locate(1, 2),
      adapter.locate(3, 4),
      adapter.locate(5, 6),
    ]);
    expect(second).toStrictEqual(first);
    expect(first.chain.map(item => item.id)).toEqual(["R5", "R4", CANADA.id]);
    expect(third.chain).toStrictEqual([
      { id: "R6", defaultLanguage: "en" },
      { id: "R4", defaultLanguage: "fr" },
      CANADA,
    ]);
    expect(callsTo("/reverse")).toHaveLength(3);
    expect(callsTo("/details")).toHaveLength(2);
    expect(lookedUpIds().sort()).toEqual(["R4", "R5", "R6"]);
    expect(findCountryBoundary).toHaveBeenCalledTimes(1);
  });

  it("make their own request when the one they wait for was stopped by another feature's signal", async () => {
    const stopReason = new Error("Stopped by SIGINT");
    const nominatim = fakeNominatim(world);
    let held = true;
    const fetch: Fetch = (url, init) => {
      if (held && route(new URL(url)) === "/details") {
        held = false;
        nominatim.calls.push(new URL(url));
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason));
        });
      }
      return nominatim.fetch(url, init);
    };
    const adapter = countingAdapter({
      retryDelaysMs: [],
      nominatimUrl: BASE_URL,
      findCountryBoundary: fakeCountries({ ca: CANADA }),
      fetch,
    });
    const stop = new AbortController();
    const stopped = adapter.locate(1, 2, stop.signal).catch((error: unknown) => error);
    const waiting = adapter.locate(3, 4, new AbortController().signal);
    await vi.waitFor(() => expect(nominatim.callsTo("/reverse")).toHaveLength(2));
    await new Promise(resolve => setTimeout(resolve, 5));
    stop.abort(stopReason);
    expect(await stopped).toBe(stopReason);
    expect((await waiting).chain.map(item => item.id)).toEqual(["R5", "R4", CANADA.id]);
    expect(nominatim.callsTo("/details")).toHaveLength(2);
  });

  it("fail together when the request they share fails", async () => {
    const { adapter, callsTo } = setUp({ ...world, details: {} });
    const outcomes = await Promise.allSettled([adapter.locate(1, 2), adapter.locate(3, 4)]);
    expect(outcomes.map(outcome => outcome.status)).toEqual(["rejected", "rejected"]);
    expect(callsTo("/details")).toHaveLength(1);
    await expect(adapter.locate(3, 4)).rejects.toThrow(/details/);
    expect(callsTo("/details")).toHaveLength(2);
  });
});
