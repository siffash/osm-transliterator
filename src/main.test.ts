import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NominatimUnavailableError } from "./adapter/nominatim";
import { TransliteratorUnavailableError } from "./core/transliteration-engine";
import { SUPPORTED_LANGUAGES } from "./core/language-resolver";
import {
  type CliOptions,
  DEFAULT_BATCH_SIZE,
  DEFAULT_CONCURRENCY,
  EXIT_CODES,
  exitCodeFor,
  exitCodeForSignal,
  formatProgress,
  formatSummary,
  HELD_UP_HINT_PERCENT,
  main,
  type MainIo,
  normalizeTargetLangs,
  parseFlags,
  RESUMED_NOTE,
  type RunSummary,
  STOPPED_NOTE,
  trackHeldUp,
  UNAVAILABLE_NOTE,
  USAGE,
  UsageError,
} from "./main";

const REQUIRED = [
  "--db-url",
  "postgres://localhost/osm",
  "--nominatim-url",
  "http://localhost:8080",
];

const ALL_FLAGS = [
  "--db-url",
  "--nominatim-url",
  "--include-poi",
  "--target-langs",
  "--batch-size",
  "--concurrency",
  "--help",
];

const optionsOf = (...extra: string[]): CliOptions => {
  const parsed = parseFlags([...REQUIRED, ...extra]);
  if (parsed.help) throw new Error("unexpected --help");
  return parsed.options;
};

const parseError = (args: string[]): string => {
  try {
    parseFlags(args);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`parseFlags accepted ${JSON.stringify(args)}`);
};

const runMain = async (args: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const codes: number[] = [];
  const io: MainIo = {
    stdout: text => out.push(text),
    stderr: text => err.push(text),
    setExitCode: code => codes.push(code),
  };
  await main(args, io);
  return { stdout: out.join(""), stderr: err.join(""), exitCodes: codes };
};

const shuffled = <T>(items: readonly T[]): T[] =>
  items
    .map((item, index) => ({ item, key: (index * 7919) % items.length }))
    .sort((a, b) => a.key - b.key)
    .map(({ item }) => item);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("--target-langs", () => {
  it('normalizes "fr, de,fr" to de,fr', () => {
    expect(optionsOf("--target-langs", "fr, de,fr").targetLangs).toEqual(["de", "fr"]);
  });

  it("trims and lower-cases each item, then drops repeats", () => {
    expect(normalizeTargetLangs("  SR ,Fr,  dE ,fr,FR")).toEqual(["de", "fr", "sr"]);
  });

  it("normalizes de,fr and fr,de to the same list", () => {
    expect(optionsOf("--target-langs", "fr,de").targetLangs).toEqual(["de", "fr"]);
    expect(optionsOf("--target-langs", "de,fr").targetLangs).toEqual(["de", "fr"]);
  });

  it("fails on xx and names it", () => {
    expect(parseError([...REQUIRED, "--target-langs", "xx"])).toMatch(/--target-langs.*\bxx\b/);
  });

  it("fails on sr-Cyrl and names it as given", () => {
    expect(parseError([...REQUIRED, "--target-langs", "sr-Cyrl"])).toMatch(
      /--target-langs.*sr-Cyrl/,
    );
    expect(parseError([...REQUIRED, "--target-langs", "fr,sr-Cyrl"])).toContain("sr-Cyrl");
  });

  it("names every offending item, and only those", () => {
    const message = parseError([...REQUIRED, "--target-langs", "fr,xx,de,yy"]);
    expect(message).toContain("unsupported language code(s): xx, yy.");
  });

  it.each(["", " ", ",", " , "])("fails on the empty list %j", value => {
    expect(parseError([...REQUIRED, `--target-langs=${value}`])).toMatch(/--target-langs.*empty/);
  });

  it.each(["fr,,de", "fr,", ",fr", "fr, ,de"])(
    "fails on an empty item in %j, quoting the list",
    value => {
      expect(parseError([...REQUIRED, `--target-langs=${value}`])).toContain(
        `--target-langs ${JSON.stringify(value)} has an empty item`,
      );
    },
  );

  it("means all 52 when left out", () => {
    expect(SUPPORTED_LANGUAGES).toHaveLength(52);
    expect(new Set(SUPPORTED_LANGUAGES).size).toBe(52);
    expect(optionsOf().targetLangs).toBeUndefined();
    expect("targetLangs" in optionsOf()).toBe(false);
  });

  it("normalizes a list naming all 52, in any order, to the same value as leaving it out", () => {
    const orders = [
      [...SUPPORTED_LANGUAGES],
      [...SUPPORTED_LANGUAGES].reverse(),
      shuffled(SUPPORTED_LANGUAGES).map(code => ` ${code.toUpperCase()} `),
      [...SUPPORTED_LANGUAGES, "fr", "de"],
    ];
    for (const order of orders) {
      expect(optionsOf("--target-langs", order.join(","))).toEqual(optionsOf());
      expect(normalizeTargetLangs(order.join(","))).toBeUndefined();
    }
  });

  it("keeps a list of 51 as a sorted list", () => {
    const list = SUPPORTED_LANGUAGES.filter(code => code !== "en");
    expect(optionsOf("--target-langs", list.join(",")).targetLangs).toEqual([...list].sort());
  });
});

describe("--batch-size and --concurrency", () => {
  it("default to 500 and 2, whatever the number of cores", () => {
    vi.spyOn(os, "availableParallelism").mockReturnValue(64);
    const options = optionsOf();
    expect(DEFAULT_BATCH_SIZE).toBe(500);
    expect(DEFAULT_CONCURRENCY).toBe(2);
    expect(options.batchSize).toBe(500);
    expect(options.concurrency).toBe(2);
    expect(optionsOf("--concurrency", "8").concurrency).toBe(8);
  });

  it("take whole numbers of at least 1", () => {
    const options = optionsOf("--batch-size", "1", "--concurrency=12");
    expect(options.batchSize).toBe(1);
    expect(options.concurrency).toBe(12);
  });

  it("rejects --concurrency -1 inside parseArgs, and --concurrency=-1 by its own check", () => {
    const message = parseError([...REQUIRED, "--concurrency", "-1"]);
    expect(message).toMatch(/ambiguous/);
    expect(message).not.toMatch(/whole number/);
    expect(parseError([...REQUIRED, "--concurrency=-1"])).toMatch(
      /--concurrency must be a whole number/,
    );
  });
});

describe("other flags", () => {
  it("parses every flag", () => {
    expect(
      optionsOf(
        "--include-poi",
        "--target-langs",
        "sr",
        "--batch-size",
        "20",
        "--concurrency",
        "3",
      ),
    ).toEqual({
      dbUrl: "postgres://localhost/osm",
      nominatimUrl: "http://localhost:8080",
      includePoi: true,
      targetLangs: ["sr"],
      batchSize: 20,
      concurrency: 3,
    });
  });

  it("defaults --include-poi to off", () => {
    expect(optionsOf().includePoi).toBe(false);
  });

  it("no longer knows --prefixed: marker keys are always written", () => {
    expect(parseError([...REQUIRED, "--prefixed"])).toMatch(/--prefixed/);
    expect(USAGE).not.toContain("--prefixed");
    expect(USAGE).toContain("name:<lang>:x-translit");
  });
});

describe("startup errors", () => {
  const cases: [string, string[], string][] = [
    ["--batch-size 0", [...REQUIRED, "--batch-size", "0"], "--batch-size"],
    ["--batch-size 1.5", [...REQUIRED, "--batch-size", "1.5"], "--batch-size"],
    ["--batch-size abc", [...REQUIRED, "--batch-size", "abc"], "--batch-size"],
    ["--batch-size=", [...REQUIRED, "--batch-size="], "--batch-size"],
    ["--concurrency 0", [...REQUIRED, "--concurrency", "0"], "--concurrency"],
    ["--concurrency -1", [...REQUIRED, "--concurrency", "-1"], "--concurrency"],
    ["--concurrency=-1", [...REQUIRED, "--concurrency=-1"], "--concurrency"],
    ["--batch-size with no value", [...REQUIRED, "--batch-size"], "--batch-size"],
    ["an unknown flag", [...REQUIRED, "--verbose"], "--verbose"],
    ["a stray positional argument", [...REQUIRED, "extra"], "extra"],
    ["--target-langs xx", [...REQUIRED, "--target-langs", "xx"], "xx"],
    ["--target-langs sr-Cyrl", [...REQUIRED, "--target-langs", "sr-Cyrl"], "sr-Cyrl"],
    ["an empty --target-langs", [...REQUIRED, "--target-langs="], "--target-langs"],
    [
      "an empty item in --target-langs",
      [...REQUIRED, "--target-langs", "fr,,de"],
      "has an empty item",
    ],
    ["no --db-url", ["--nominatim-url", "http://localhost:8080"], "--db-url"],
    ["no --nominatim-url", ["--db-url", "postgres://localhost/osm"], "--nominatim-url"],
    [
      "a --nominatim-url without a scheme",
      ["--db-url", "postgres://localhost/osm", "--nominatim-url", "localhost:8080"],
      '--nominatim-url must be an http:// or https:// URL, e.g. http://localhost:8080, got "localhost:8080"',
    ],
    [
      "a --nominatim-url that is not a URL",
      ["--db-url", "postgres://localhost/osm", "--nominatim-url", "y"],
      "--nominatim-url must be an http:// or https:// URL",
    ],
    [
      "a --nominatim-url with another scheme",
      ["--db-url", "postgres://localhost/osm", "--nominatim-url", "ftp://localhost"],
      "--nominatim-url must be an http:// or https:// URL",
    ],
    [
      "a bad --batch-size before a bad --nominatim-url",
      ["--db-url", "x", "--nominatim-url", "y", "--batch-size", "0"],
      "--batch-size must be a whole number",
    ],
    [
      "a bad --target-langs before a bad --nominatim-url",
      ["--db-url", "x", "--nominatim-url", "y", "--target-langs", "fr,,de"],
      "has an empty item",
    ],
    ["a blank --db-url", ["--db-url=", "--nominatim-url", "http://localhost:8080"], "--db-url"],
    [
      "a repeated --target-langs",
      [...REQUIRED, "--target-langs", "fr", "--target-langs", "de"],
      "--target-langs is given more than once",
    ],
    [
      "a repeated --target-langs with the same value",
      [...REQUIRED, "--target-langs=fr", "--target-langs", "fr"],
      "--target-langs is given more than once",
    ],
    [
      "a repeated --db-url",
      ["--db-url", "a", "--db-url=b", "--nominatim-url", "c"],
      "--db-url is given more than once",
    ],
    [
      "a repeated --nominatim-url",
      [...REQUIRED, "--nominatim-url", "http://localhost:8081"],
      "--nominatim-url is given more than once",
    ],
    [
      "a repeated --batch-size",
      [...REQUIRED, "--batch-size", "10", "--batch-size=20"],
      "--batch-size is given more than once",
    ],
    [
      "a repeated --concurrency",
      [...REQUIRED, "--concurrency", "2", "--concurrency", "2"],
      "--concurrency is given more than once",
    ],
    [
      "a repeated --include-poi",
      [...REQUIRED, "--include-poi", "--include-poi"],
      "--include-poi is given more than once",
    ],
    [
      "a repeated --target-langs",
      ["--target-langs", "fr", ...REQUIRED, "--target-langs", "de"],
      "--target-langs is given more than once",
    ],
  ];

  it.each(cases)("%s: parseFlags throws, naming %s", (_, args, named) => {
    expect(parseError(args)).toContain(named);
  });

  it.each(cases)("%s: exit code 2, the message on stderr, no stack trace", async (_, args) => {
    const result = await runMain(args);
    const message = parseError(args);
    expect(result.exitCodes).toEqual([2]);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toMatch(/^\s+at /m);
    expect(result.stderr).not.toContain("main.ts");
  });
});

describe("--nominatim-url", () => {
  it.each(["http://localhost:8080", "https://example.org/nominatim/", "HTTP://127.0.0.1:8080"])(
    "accepts %s as it is given",
    url => {
      const parsed = parseFlags(["--db-url", "postgres://localhost/osm", "--nominatim-url", url]);
      expect(parsed.help ? undefined : parsed.options.nominatimUrl).toBe(url);
    },
  );

  it("is trimmed, so the run uses the value that was checked", () => {
    const parsed = parseFlags(["--db-url", "x", "--nominatim-url", "  http://localhost:8080 "]);
    expect(parsed).toMatchObject({ options: { nominatimUrl: "http://localhost:8080" } });
  });
});

describe("--help", () => {
  it("prints the usage of all eight flags to stdout and exits 0", async () => {
    expect(await runMain(["--help"])).toEqual({ stdout: USAGE, stderr: "", exitCodes: [0] });
    for (const flag of ALL_FLAGS) expect(USAGE).toContain(flag);
  });

  it.each([
    ["an unknown flag", ["--verbose", "--help"]],
    ["a flag missing its value", ["--help", "--batch-size"]],
    ["an invalid value", ["--batch-size", "0", "--help"]],
    ["--concurrency -1", ["--concurrency", "-1", "--help"]],
    ["an unsupported language", ["--help", "--target-langs", "xx"]],
    ["a stray positional argument", ["extra", "--help"]],
    ["a repeated flag", ["--include-poi", "--include-poi", "--help"]],
    ["a repeated --help", ["--help", "--help"]],
    ["the required flags", [...REQUIRED, "--help"]],
  ])("works next to %s, without the required flags", async (_, args) => {
    expect(parseFlags(args)).toEqual({ help: true });
    expect(await runMain(args)).toEqual({ stdout: USAGE, stderr: "", exitCodes: [0] });
  });
});

describe("a valid command line", () => {
  it("goes on to the run: an unreachable database is an error on stderr and exit code 3", async () => {
    const result = await runMain([
      "--db-url",
      "postgresql://127.0.0.1:1/osm",
      "--nominatim-url",
      "http://127.0.0.1:1",
      "--target-langs",
      "fr,de",
    ]);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^Error: \S.*ECONNREFUSED/);
    expect(result.stderr).toContain(`\n${UNAVAILABLE_NOTE}\n`);
    expect(result.stderr).not.toContain("--help");
    expect(result.stderr).not.toMatch(/^\s+at /m);
    expect(result.exitCodes).toEqual([3]);
  });
});

describe("exitCodeFor", () => {
  const withCode = (message: string, code: string) => Object.assign(new Error(message), { code });
  const wrapped = (cause: unknown) =>
    new Error("N1: outer", { cause: new Error("middle", { cause }) });

  it("has 0 for a clean finish, 1 for a failure, 2 for usage, 3 for an unreachable service", () => {
    expect(EXIT_CODES).toEqual({ ok: 0, failed: 1, usage: 2, unavailable: 3 });
  });

  it.each<[string, unknown]>([
    ["a UsageError", new UsageError("different flags")],
    ["a UsageError as a cause", wrapped(new UsageError("different flags"))],
  ])("gives 2 for %s", (_, error) => {
    expect(exitCodeFor(error)).toBe(2);
  });

  it.each<[string, unknown]>([
    ["a NominatimUnavailableError", new NominatimUnavailableError("gave up")],
    [
      "a NominatimUnavailableError under a feature error",
      wrapped(new NominatimUnavailableError("x")),
    ],
    ["ECONNREFUSED", withCode("connect ECONNREFUSED 127.0.0.1:5432", "ECONNREFUSED")],
    [
      "ECONNREFUSED inside an AggregateError",
      new AggregateError([withCode("connect ECONNREFUSED ::1:5432", "ECONNREFUSED")]),
    ],
    ["ECONNRESET under a failed write", wrapped(withCode("read ECONNRESET", "ECONNRESET"))],
    ["ETIMEDOUT", withCode("connect ETIMEDOUT", "ETIMEDOUT")],
    ["EAI_AGAIN", withCode("getaddrinfo EAI_AGAIN db", "EAI_AGAIN")],
    ["ENOTFOUND", withCode("getaddrinfo ENOTFOUND nominatim", "ENOTFOUND")],
    [
      "a refused Unix socket (ENOENT on connect)",
      Object.assign(withCode("connect ENOENT /tmp/.s.PGSQL.5432", "ENOENT"), {
        syscall: "connect",
      }),
    ],
    ["SQLSTATE 57P01 (admin shutdown)", withCode("terminating connection", "57P01")],
    ["SQLSTATE 57P03 (starting up)", withCode("the database system is starting up", "57P03")],
    ["SQLSTATE 53300 (too many connections)", withCode("too many clients", "53300")],
    ["SQLSTATE class 08", withCode("connection failure", "08006")],
    ["pg's lost connection", wrapped(new Error("Connection terminated unexpectedly"))],
    ["pg's connection timeout", new Error("Connection terminated due to connection timeout")],
    ["pg-pool's connection timeout", new Error("timeout exceeded when trying to connect")],
    [
      "pg's query on a client whose connection broke",
      new Error("Client has encountered a connection error and is not queryable"),
    ],
  ])("gives 3 for %s", (_, error) => {
    expect(exitCodeFor(error)).toBe(3);
  });

  it.each<[string, unknown]>([
    ["a plain error", new Error("boom")],
    ["a Nominatim HTTP 400", wrapped(new Error("Nominatim GET x: HTTP 400: bad"))],
    ["a failed worker", new TransliteratorUnavailableError("A transliteration worker failed")],
    [
      "ENOENT outside a connection",
      Object.assign(withCode("open ENOENT x", "ENOENT"), { syscall: "open" }),
    ],
    ["a password failure (28P01)", withCode("password authentication failed", "28P01")],
    ["a missing database (3D000)", withCode('database "osm" does not exist', "3D000")],
    ["a missing table (42P01)", withCode('relation "features" does not exist', "42P01")],
    ["a protocol violation (08P01)", withCode("invalid message format", "08P01")],
    ["pg's deliberately ended client", new Error("Connection terminated")],
    ["a numeric code", Object.assign(new Error("x"), { code: 8 })],
    ["a thrown string", "boom"],
    [
      "an error whose cause is itself",
      (() => {
        const error = new Error("loop");
        error.cause = error;
        return error;
      })(),
    ],
  ])("gives 1 for %s", (_, error) => {
    expect(exitCodeFor(error)).toBe(1);
  });
});

const summaryOf = (extra: Partial<RunSummary> = {}): RunSummary => ({
  resumed: false,
  stopped: false,
  processed: 20,
  totals: { fr: 12, de: 3, sr: 0 },
  skips: { wholeFeature: 4, validation: 1, emptyResult: 2, transliterationError: 0 },
  transliterationErrorsByPair: {},
  ignoredEntries: {},
  ...extra,
});

describe("formatSummary", () => {
  it("lists the totals per language and the four skip counts", () => {
    expect(formatSummary(summaryOf())).toBe(
      [
        "Features processed: 20",
        "Names filled per language:",
        "  de: 3",
        "  fr: 12",
        "  sr: 0",
        "Skipped:",
        "  names whose source text failed the check for its language: 1",
        "  features with no usable source name: 4",
        "  names whose transliteration came back empty: 2",
        "  names whose transliteration failed: 0",
        "",
      ].join("\n"),
    );
  });

  it("says so when nothing was filled", () => {
    expect(formatSummary(summaryOf({ totals: {} }))).toContain(
      "Names filled per language:\n  (none)\nSkipped:",
    );
  });

  it("lists the transliteration errors per language pair only when there are any", () => {
    const text = formatSummary(
      summaryOf({
        skips: { wholeFeature: 0, validation: 0, emptyResult: 0, transliterationError: 3 },
        transliterationErrorsByPair: { "ru->lt": 1, "en->fr": 2 },
      }),
    );
    expect(text).toContain(
      "  names whose transliteration failed: 3\nFailed transliterations per language pair:\n  en->fr: 2\n  ru->lt: 1\n",
    );
    expect(formatSummary(summaryOf())).not.toContain("per language pair");
  });

  it("prints the left-out boundaries, levels in order then unknown, and then the features without a country boundary", () => {
    const text = formatSummary(
      summaryOf({ ignoredEntries: { country: 3, unknown: 1, "10": 4, "6": 2 } }),
    );
    expect(text.split("\n").slice(-3)).toEqual([
      "Boundaries left out of the default_language lookup, as Nominatim gave them no OSM ID " +
        "or no numeric admin_level, per admin_level: 6: 2, 10: 4, unknown: 1",
      "Features without a country boundary: 3",
      "",
    ]);
  });

  it("prints each of those two lines only when it has something to count", () => {
    const levelsOnly = formatSummary(summaryOf({ ignoredEntries: { "6": 2 } }));
    expect(levelsOnly).toContain("per admin_level: 6: 2\n");
    expect(levelsOnly).not.toContain("country boundary");
    const countryOnly = formatSummary(summaryOf({ ignoredEntries: { country: 2 } }));
    expect(countryOnly).toMatch(/\nFeatures without a country boundary: 2\n$/);
    expect(countryOnly).not.toContain("admin_level");
    expect(formatSummary(summaryOf())).not.toMatch(/admin_level|country boundary/);
  });

  it("puts the resume note at the top of a resumed run only", () => {
    expect(formatSummary(summaryOf({ resumed: true })).split("\n")[0]).toBe(RESUMED_NOTE);
    expect(formatSummary(summaryOf())).not.toContain(RESUMED_NOTE);
  });

  it("puts the stop note first, above the resume note, for a stopped run only", () => {
    const lines = formatSummary(summaryOf({ stopped: true, resumed: true })).split("\n");
    expect(lines.slice(0, 3)).toEqual([STOPPED_NOTE, RESUMED_NOTE, "Features processed: 20"]);
    expect(formatSummary(summaryOf())).not.toContain(STOPPED_NOTE);
  });
});

describe("formatProgress", () => {
  const state = { done: 0, counting: false, processedThisRun: 0, elapsedMs: 30_000 };

  it("gives the count, the share of the total, the rate and the time left", () => {
    expect(
      formatProgress({
        ...state,
        done: 1_500_000,
        total: 12_000_000,
        processedThisRun: 900_000,
        elapsedMs: 3_600_000,
      }),
    ).toBe(
      "Progress: 1,500,000 of 12,000,000 features (12.5%), 250 features/second, about 11 h 40 min left",
    );
  });

  it("rates only this run's features, and counts those done before a resume as done", () => {
    expect(formatProgress({ ...state, done: 1_030, total: 2_000, processedThisRun: 30 })).toBe(
      "Progress: 1,030 of 2,000 features (51.5%), 1.0 features/second, about 16 min left",
    );
  });

  it("says when the features in scope are still being counted", () => {
    expect(formatProgress({ ...state, done: 600, counting: true, processedThisRun: 600 })).toBe(
      "Progress: 600 features done (still counting the features in scope), 20 features/second",
    );
  });

  it("gives no total after the count failed", () => {
    expect(formatProgress({ ...state, done: 600, processedThisRun: 600 })).toBe(
      "Progress: 600 features done, 20 features/second",
    );
  });

  it("gives no rate before the first feature of this run", () => {
    expect(formatProgress({ ...state, done: 40, total: 100 })).toBe(
      "Progress: 40 of 100 features (40.0%)",
    );
  });

  it("rounds the share down, so it reads 100% only at the end", () => {
    expect(formatProgress({ ...state, done: 9_999, total: 10_000, processedThisRun: 9_999 })).toBe(
      "Progress: 9,999 of 10,000 features (99.9%), 333 features/second, less than a minute left",
    );
  });

  it("never shows more done than in scope", () => {
    expect(formatProgress({ ...state, done: 12, total: 10, processedThisRun: 12 })).toBe(
      "Progress: 12 of 12 features (100.0%), 0.4 features/second, less than a minute left",
    );
  });

  it.each([
    [1, 30_000, "under 0.1 features/second"],
    [4, 30_000, "0.1 features/second"],
    [299, 30_000, "10 features/second"],
  ])("writes %i features in %i ms as %s", (processed, elapsedMs, rate) => {
    expect(
      formatProgress({ ...state, done: processed, processedThisRun: processed, elapsedMs }),
    ).toBe(`Progress: ${processed} features done, ${rate}`);
  });

  it.each([
    [3_599, "about 1 h left"],
    [3_630, "about 1 h 1 min left"],
    [600, "about 10 min left"],
    [29, "less than a minute left"],
  ])("writes %i seconds left as %s", (seconds, left) => {
    expect(
      formatProgress({ ...state, total: seconds, processedThisRun: 30, elapsedMs: 30_000 }),
    ).toMatch(new RegExp(`, ${left}$`));
  });
});

describe("formatProgress's hint", () => {
  const line = "Progress: 300 of 1,000 features (30.0%), 10 features/second, about 1 min left";
  const state = {
    done: 300,
    total: 1_000,
    counting: false,
    processedThisRun: 300,
    elapsedMs: 30_000,
  };

  it("says how much of the time transliteration held the run up, and suggests one more worker", () => {
    expect(formatProgress({ ...state, heldUpShare: 0.354, concurrency: 1 })).toBe(
      `${line} (transliteration held it up 35% of the time: try --concurrency 2)`,
    );
    expect(formatProgress({ ...state, heldUpShare: 1, concurrency: 4 })).toBe(
      `${line} (transliteration held it up 100% of the time: try --concurrency 5)`,
    );
  });

  it(`starts at ${HELD_UP_HINT_PERCENT}%, after rounding`, () => {
    expect(HELD_UP_HINT_PERCENT).toBe(10);
    expect(formatProgress({ ...state, heldUpShare: 0.095, concurrency: 2 })).toBe(
      `${line} (transliteration held it up 10% of the time: try --concurrency 3)`,
    );
    expect(formatProgress({ ...state, heldUpShare: 0.094, concurrency: 2 })).toBe(line);
    expect(formatProgress({ ...state, heldUpShare: 0, concurrency: 2 })).toBe(line);
  });

  it("gives no hint without a concurrency", () => {
    expect(formatProgress({ ...state, heldUpShare: 0.5 })).toBe(line);
  });
});

describe("trackHeldUp", () => {
  const deferred = () => {
    let resolve!: (value: string[]) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<string[]>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    return { promise, resolve, reject };
  };

  const setUp = (concurrency: number) => {
    let time = 0;
    const tracker = trackHeldUp(() => time, concurrency);
    const calls: ReturnType<typeof deferred>[] = [];
    const transliterate = tracker.transliterate(() => {
      const call = deferred();
      calls.push(call);
      return call.promise;
    });
    const options = { from: "fr", to: "de", spelling: "established" } as const;
    return {
      tracker,
      calls,
      start: () => transliterate(["Montréal"], options),
      advance: (ms: number) => {
        time += ms;
      },
      at: () => tracker.heldMs(time),
    };
  };

  it("at --concurrency 1 counts the time a transliterate call is running, overlapping calls once", async () => {
    const { calls, start, advance, at } = setUp(1);
    advance(1_000);
    expect(at()).toBe(0);
    const first = start();
    advance(2_000);
    const second = start();
    advance(3_000);
    calls[0]?.resolve(["Montreal"]);
    await first;
    advance(4_000);
    expect(at()).toBe(9_000);
    calls[1]?.reject(new Error("failed"));
    await expect(second).rejects.toThrow("failed");
    advance(5_000);
    expect(at()).toBe(9_000);
  });

  it("above --concurrency 1 counts only the time the run waits for a batch while it is transliterated", async () => {
    const { tracker, calls, start, advance, at } = setUp(2);
    const running = start();
    advance(2_000);
    expect(at()).toBe(0);
    let finish!: () => void;
    const waiting = tracker.waitFor(
      new Promise<void>(resolve => {
        finish = resolve;
      }),
    );
    advance(3_000);
    expect(at()).toBe(3_000);
    calls[0]?.resolve(["Montreal"]);
    await running;
    advance(4_000);
    expect(at()).toBe(3_000);
    finish();
    await waiting;
    advance(5_000);
    expect(at()).toBe(3_000);
  });

  it("stops counting when the batch waited for fails", async () => {
    const { tracker, start, advance, at } = setUp(2);
    void start();
    const waiting = tracker.waitFor(Promise.reject(new Error("write failed")));
    advance(1_000);
    await expect(waiting).rejects.toThrow("write failed");
    advance(2_000);
    expect(at()).toBe(1_000);
  });
});

describe("exitCodeForSignal", () => {
  it("gives 130 for SIGINT and 143 for SIGTERM", () => {
    expect(exitCodeForSignal("SIGINT")).toBe(130);
    expect(exitCodeForSignal("SIGTERM")).toBe(143);
  });
});

describe("main with the real process", () => {
  const withProcess = async (argv: string[], action: () => Promise<unknown>) => {
    const savedArgv = process.argv;
    const savedExitCode = process.exitCode;
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    process.argv = ["node", "osm-transliterator", ...argv];
    try {
      await action();
      return {
        stdout: stdout.mock.calls.map(([text]) => String(text)).join(""),
        stderr: stderr.mock.calls.map(([text]) => String(text)).join(""),
        exitCode: process.exitCode,
      };
    } finally {
      process.argv = savedArgv;
      process.exitCode = savedExitCode;
    }
  };

  it("reads process.argv, prints --help on process.stdout and sets process.exitCode to 0", async () => {
    expect(await withProcess(["--help"], () => main())).toEqual({
      stdout: USAGE,
      stderr: "",
      exitCode: 0,
    });
  });

  it("listens for SIGINT and SIGTERM only while the run is going", async () => {
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const result = await withProcess(
      ["--db-url", "postgresql://127.0.0.1:1/osm", "--nominatim-url", "http://127.0.0.1:1"],
      async () => {
        const running = main();
        expect(process.listenerCount("SIGINT")).toBe(before[0] + 1);
        expect(process.listenerCount("SIGTERM")).toBe(before[1] + 1);
        await running;
      },
    );
    expect(result.exitCode).toBe(3);
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
  });

  it("listens for no signal for --help or a flag error", async () => {
    const before = process.listenerCount("SIGINT");
    const running = withProcess(["--help"], () => main());
    expect(process.listenerCount("SIGINT")).toBe(before);
    await running;
  });

  it("prints an error on process.stderr and sets process.exitCode to 2", async () => {
    const result = await withProcess([...REQUIRED, "--batch-size", "0"], () => main());
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--batch-size must be a whole number");
    expect(result.exitCode).toBe(2);
  });

  it("does nothing when imported", async () => {
    vi.resetModules();
    const result = await withProcess(["--help"], () => import("./main"));
    expect(result).toEqual({ stdout: "", stderr: "", exitCode: undefined });
  });
});
