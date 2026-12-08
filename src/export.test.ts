import { describe, expect, it } from "vitest";
import {
  EXPORT_USAGE,
  type ExportSummary,
  formatExportProgress,
  formatExportSummary,
  mainExport,
  parseExportFlags,
} from "./export";
import { EXIT_CODES, main, type MainIo, USAGE } from "./main";

const REQUIRED = [
  "--db-url",
  "postgres://localhost/osm",
  "--input",
  "region.osm.pbf",
  "--output",
  "region-named.osm.pbf",
];

const capture = () => {
  const out = { stdout: "", stderr: "", exitCode: undefined as number | undefined };
  const io: MainIo = {
    stdout: text => {
      out.stdout += text;
    },
    stderr: text => {
      out.stderr += text;
    },
    setExitCode: code => {
      out.exitCode = code;
    },
  };
  return { out, io };
};

describe("parseExportFlags", () => {
  it("reads the flags", () => {
    expect(parseExportFlags(REQUIRED)).toEqual({
      help: false,
      options: {
        dbUrl: "postgres://localhost/osm",
        input: "region.osm.pbf",
        output: "region-named.osm.pbf",
      },
    });
  });

  it("has no --unprefix flag: the plain keys are always written", () => {
    expect(() => parseExportFlags([...REQUIRED, "--unprefix"])).toThrow(/--unprefix/);
  });

  it("finds --help anywhere before --, even next to an invalid flag", () => {
    expect(parseExportFlags(["--help"])).toEqual({ help: true });
    expect(parseExportFlags(["--bogus", "--help"])).toEqual({ help: true });
    expect(() => parseExportFlags(["--", "--help"])).toThrow();
  });

  it("requires --db-url, --input and --output", () => {
    for (const flag of ["--db-url", "--input", "--output"]) {
      const index = REQUIRED.indexOf(flag);
      const args = [...REQUIRED.slice(0, index), ...REQUIRED.slice(index + 2)];
      expect(() => parseExportFlags(args)).toThrow(`Missing required flag ${flag}`);
      const blank = [...REQUIRED];
      blank[index + 1] = "  ";
      expect(() => parseExportFlags(blank)).toThrow(`Missing required flag ${flag}`);
    }
  });

  it("requires an output file name ending in .pbf", () => {
    const args = [...REQUIRED];
    args[5] = "region-named.osm";
    expect(() => parseExportFlags(args)).toThrow(
      '--output must name a .pbf file (the output is always PBF), got "region-named.osm"',
    );
    args[5] = "REGION.OSM.PBF";
    expect(parseExportFlags(args)).toMatchObject({ options: { output: "REGION.OSM.PBF" } });
  });

  it("rejects unknown and repeated flags and stray arguments", () => {
    expect(() => parseExportFlags([...REQUIRED, "--prefixed"])).toThrow();
    expect(() => parseExportFlags([...REQUIRED, "stray"])).toThrow();
    expect(() => parseExportFlags([...REQUIRED, "--input", "other.osm.pbf"])).toThrow(
      "--input is given more than once",
    );
  });
});

const SUMMARY: ExportSummary = {
  output: "region-named.osm.pbf",
  objects: 149385930,
  changed: 680862,
  added: 35362798,
  plain: 35360112,
};

describe("formatExportSummary", () => {
  it("lists the counts", () => {
    expect(formatExportSummary(SUMMARY)).toBe(
      "Wrote region-named.osm.pbf\n" +
        "Objects copied: 149385930\n" +
        "Features with new names: 680862\n" +
        "Name tags added: 35362798\n" +
        "Plain name tags added: 35360112\n",
    );
  });
});

describe("formatExportProgress", () => {
  it("gives the objects copied, where the copy is, and the features changed", () => {
    expect(
      formatExportProgress({
        objects: 10_468_105,
        changed: 4_948,
        added: 0,
        plain: 0,
        lastType: "N",
      }),
    ).toBe(
      "Progress: 10,468,105 objects copied (now at nodes), 4,948 of them with new names so far",
    );
    expect(formatExportProgress({ objects: 0, changed: 0, added: 0, plain: 0 })).toBe(
      "Progress: 0 objects copied, 0 of them with new names so far",
    );
  });
});

describe("mainExport", () => {
  it("prints the usage for --help and exits 0", async () => {
    const { out, io } = capture();
    await mainExport(["--help"], io);
    expect(out).toEqual({ stdout: EXPORT_USAGE, stderr: "", exitCode: EXIT_CODES.ok });
  });

  it("reports a flag error with exit code 2 and points to the export usage", async () => {
    const { out, io } = capture();
    await mainExport(["--input", "x.osm.pbf"], io);
    expect(out).toEqual({
      stdout: "",
      stderr:
        "Error: Missing required flag --db-url\nRun osm-transliterator export --help to see the usage.\n",
      exitCode: EXIT_CODES.usage,
    });
  });

  it("reports a missing input file with exit code 2, before touching the database", async () => {
    const { out, io } = capture();
    await mainExport(
      [
        "--db-url",
        "postgresql://127.0.0.1:1/none",
        "--input",
        "/nonexistent/region.osm.pbf",
        "--output",
        "out.osm.pbf",
      ],
      io,
    );
    expect(out).toEqual({
      stdout: "",
      stderr: "Error: --input /nonexistent/region.osm.pbf: no such file\n",
      exitCode: EXIT_CODES.usage,
    });
  });
});

describe("main", () => {
  it("hands everything after export to the export command", async () => {
    const { out, io } = capture();
    await main(["export", "--help"], io);
    expect(out.stdout).toBe(EXPORT_USAGE);
  });

  it("treats export anywhere but first as a stray argument", async () => {
    const { out, io } = capture();
    await main(["--help", "export"], io);
    expect(out.stdout).toBe(USAGE);
    const second = capture();
    await main(["--db-url", "x", "export"], second.io);
    expect(second.out.exitCode).toBe(EXIT_CODES.usage);
  });

  it("names the export command in the usage", () => {
    expect(USAGE).toContain(
      "       osm-transliterator export --db-url <connection-string> --input <file>\n" +
        "                                 --output <file>\n",
    );
    expect(EXPORT_USAGE.startsWith("Usage: osm-transliterator export --db-url")).toBe(true);
  });
});
