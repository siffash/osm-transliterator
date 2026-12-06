import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SUPPORTED_LANGUAGES } from "./core/language-resolver";
import {
  type CliOptions,
  DEFAULT_BATCH_SIZE,
  main,
  type MainIo,
  normalizeTargetLangs,
  parseFlags,
  USAGE,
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
  "--prefixed",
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
  it("default to 500 and os.availableParallelism()", () => {
    const options = optionsOf();
    expect(DEFAULT_BATCH_SIZE).toBe(500);
    expect(options.batchSize).toBe(500);
    expect(options.concurrency).toBe(os.availableParallelism());
  });

  it("takes the --concurrency default from os.availableParallelism()", () => {
    vi.spyOn(os, "availableParallelism").mockReturnValue(37);
    expect(optionsOf().concurrency).toBe(37);
    expect(optionsOf("--concurrency", "2").concurrency).toBe(2);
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
        "--prefixed",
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
      prefixed: true,
      targetLangs: ["sr"],
      batchSize: 20,
      concurrency: 3,
    });
  });

  it("defaults --include-poi and --prefixed to off", () => {
    const options = optionsOf();
    expect(options.includePoi).toBe(false);
    expect(options.prefixed).toBe(false);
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
    ["no --db-url", ["--nominatim-url", "http://localhost:8080"], "--db-url"],
    ["no --nominatim-url", ["--db-url", "postgres://localhost/osm"], "--nominatim-url"],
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
      "a repeated --prefixed",
      ["--prefixed", ...REQUIRED, "--prefixed"],
      "--prefixed is given more than once",
    ],
  ];

  it.each(cases)("%s: parseFlags throws, naming %s", (_, args, named) => {
    expect(parseError(args)).toContain(named);
  });

  it.each(cases)("%s: exit code 1, the message on stderr, no stack trace", async (_, args) => {
    const result = await runMain(args);
    const message = parseError(args);
    expect(result.exitCodes).toEqual([1]);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toMatch(/^\s+at /m);
    expect(result.stderr).not.toContain("main.ts");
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
    ["a repeated flag", ["--prefixed", "--prefixed", "--help"]],
    ["a repeated --help", ["--help", "--help"]],
    ["the required flags", [...REQUIRED, "--help"]],
  ])("works next to %s, without the required flags", async (_, args) => {
    expect(parseFlags(args)).toEqual({ help: true });
    expect(await runMain(args)).toEqual({ stdout: USAGE, stderr: "", exitCodes: [0] });
  });
});

describe("a valid command line", () => {
  it("prints no error and leaves the exit code at 0", async () => {
    const result = await runMain([...REQUIRED, "--target-langs", "fr,de"]);
    expect(result.stderr).toBe("");
    expect(result.exitCodes).toEqual([0]);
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

  it("prints an error on process.stderr and sets process.exitCode to 1", async () => {
    const result = await withProcess([...REQUIRED, "--batch-size", "0"], () => main());
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--batch-size must be a whole number");
    expect(result.exitCode).toBe(1);
  });

  it("does nothing when imported", async () => {
    vi.resetModules();
    const result = await withProcess(["--help"], () => import("./main"));
    expect(result).toEqual({ stdout: "", stderr: "", exitCode: undefined });
  });
});
