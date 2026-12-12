import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { throwawayDatabases, type ThrowawayDatabase } from "../test/throwaway-db";
import { FileMismatchError } from "./adapter/opl";
import { createOsmiumAdapter, type OsmiumAdapter } from "./adapter/osmium";
import { createPostgresAdapter, type PostgresAdapter } from "./adapter/postgres";
import { UsageError } from "./cli-common";
import { plainKey } from "./core/name-export";
import { type ExportOptions, runExport } from "./export";

const FIXTURE = fileURLToPath(new URL("../test/fixtures/export.osm", import.meta.url));
const LUA_CONFIG = fileURLToPath(new URL("../import/features.lua", import.meta.url));

const REPLICATION_HEADER = {
  osmosis_replication_base_url: "https://example.org/updates",
  osmosis_replication_sequence_number: "4992",
  osmosis_replication_timestamp: "2026-12-04T21:21:30Z",
};

const RUN_NAMES: Record<string, Record<string, string>> = {
  N1: {
    "name:de:x-translit": "Saint-Jérôme, Québec",
    "name:ja:x-translit": "サン=ジェローム",
    "name:ru:x-translit": "Сен-Жером",
  },
  W10: { "name:sr-Latn:x-translit": "Ulica", "name:en:x-translit": "Ulitsa" },
  R20: { "name:ar:x-translit": "بكين", "name:ru:x-translit": "Бэйцзинху" },
};

const databases = throwawayDatabases("osmt_export");

let workDir: string;
let input: string;
let db: ThrowawayDatabase;
let reimported: ThrowawayDatabase;
let postgres: PostgresAdapter;
let osmium: OsmiumAdapter;
let outputCount = 0;

const osmiumCat = (args: string[]): string => execFileSync("osmium", args, { encoding: "utf8" });

const opl = (file: string, format = "opl"): string[] =>
  osmiumCat(["cat", "-f", format, "-o", "-", file]).trimEnd().split("\n");

const fileHeader = (file: string) =>
  (
    JSON.parse(osmiumCat(["fileinfo", "-j", file])) as {
      header: { option: Record<string, string> };
    }
  ).header;

const importInto = async (target: ThrowawayDatabase, file: string): Promise<void> => {
  await target.client.query("DROP TABLE IF EXISTS features, osm2pgsql_properties");
  execFileSync(
    "osm2pgsql",
    ["-O", "flex", "-S", LUA_CONFIG, "--slim", "--drop", "-d", target.name, file],
    { stdio: "pipe" },
  );
};

const allTags = async (client: pg.Client) => {
  const { rows } = await client.query<{ id: string; tags: Record<string, string> }>(
    `SELECT osm_type || osm_id AS id, tags FROM features ORDER BY osm_type, osm_id`,
  );
  return Object.fromEntries(rows.map(row => [row.id, row.tags]));
};

const simulateRun = async (client: pg.Client): Promise<void> => {
  for (const [id, names] of Object.entries(RUN_NAMES)) {
    await client.query(
      `UPDATE features SET tags = tags || $3::jsonb WHERE osm_type = $1 AND osm_id = $2`,
      [id[0], Number(id.slice(1)), JSON.stringify(names)],
    );
  }
};

const nextOutput = (): string => join(workDir, `out-${++outputCount}.osm.pbf`);

const optionsFor = (output: string): ExportOptions => ({ dbUrl: db.url, input, output });

const withPlainKeys = (tags: Record<string, Record<string, string>>) =>
  Object.fromEntries(
    Object.entries(tags).map(([id, row]) => {
      const plain: Record<string, string> = {};
      for (const [key, value] of Object.entries(row)) {
        const plainName = plainKey(key);
        if (plainName !== undefined && !Object.hasOwn(row, plainName)) plain[plainName] = value;
      }
      return [id, { ...row, ...plain }];
    }),
  );

const leftovers = (): string[] => readdirSync(workDir).filter(name => name.endsWith(".tmp"));

const fieldsWithoutTags = (line: string): string =>
  line
    .split(" ")
    .filter(field => !field.startsWith("T"))
    .join(" ");

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "osmt-export-"));
  input = join(workDir, "region.osm.pbf");
  osmiumCat([
    "cat",
    FIXTURE,
    "-o",
    input,
    ...Object.entries(REPLICATION_HEADER).map(
      ([name, value]) => `--output-header=${name}=${value}`,
    ),
  ]);
  db = await databases.create("source");
  reimported = await databases.create("reimported");
  postgres = createPostgresAdapter({ dbUrl: db.url });
  osmium = createOsmiumAdapter();
}, 60_000);

afterAll(async () => {
  await postgres?.close();
  await databases.dropAll();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await importInto(db, input);
  await simulateRun(db.client);
}, 60_000);

describe("runExport", () => {
  it("writes the names into a copy of the file and keeps everything else", async () => {
    const output = nextOutput();
    const before = await allTags(db.client);
    const summary = await runExport(optionsFor(output), { postgres, osmium });
    expect(summary).toEqual({ output, objects: 7, changed: 4, added: 7, plain: 8 });
    const original = opl(input);
    const written = opl(output);
    expect(written.map(fieldsWithoutTags)).toEqual(original.map(fieldsWithoutTags));
    const changed = new Set(["n1", "n5", "w10", "r20"]);
    for (const [index, line] of written.entries()) {
      if (!changed.has(line.split(" ")[0])) expect(line).toBe(original[index]);
    }
    expect(written[0]).toBe(
      "n1 v2 dV c0 t2026-12-01T10:00:00Z i0 u Tplace=town,name=Saint-Jérôme%2c%%20%Québec," +
        "name:de=Saint-Jérôme%2c%%20%Québec,name:de:x-translit=Saint-Jérôme%2c%%20%Québec," +
        "name:ja=%30b5%%30f3%%3d%%30b8%%30a7%%30ed%%30fc%%30e0%," +
        "name:ja:x-translit=%30b5%%30f3%%3d%%30b8%%30a7%%30ed%%30fc%%30e0%," +
        "name:ru=Сен-Жером,name:ru:x-translit=Сен-Жером x-73.6 y45.5",
    );
    expect(written[4]).toBe(
      "n5 v1 dV c0 t2020-01-01T00:00:00Z i0 u Tnatural=peak,name=Mont%20%Royal," +
        "name:en:x-translit=Mount%20%Royal,name:en=Mount%20%Royal x-73.6 y45.54",
    );
    expect(written[5]).toBe(
      "w10 v3 dV c0 t2025-05-05T05:05:05Z i0 u Thighway=residential,name=Улица,name:sr=Улица," +
        "name:en=Ulitsa,name:en:x-translit=Ulitsa,name:sr-Latn=Ulica,name:sr-Latn:x-translit=Ulica Nn2,n4",
    );
    const header = fileHeader(output);
    expect(Object.values(header.option)).not.toContain("LocationsOnWays");
    expect(header).toEqual({
      boxes: [[-73.8, 45.4, -73.4, 45.7]],
      with_history: false,
      option: expect.objectContaining({
        ...REPLICATION_HEADER,
        sorting: "Type_then_ID",
        pbf_optional_feature_0: "Sort.Type_then_ID",
      }) as unknown,
    });
    expect(await allTags(db.client)).toEqual(before);
    await importInto(reimported, output);
    expect(await allTags(reimported.client)).toEqual(withPlainKeys(before));
    const { rows } = await reimported.client.query<{ value: string }>(
      `SELECT value FROM osm2pgsql_properties WHERE property = 'current_timestamp'`,
    );
    expect(rows[0].value).toBe("2026-12-04T21:19:52Z");
    expect(leftovers()).toEqual([]);
  }, 60_000);

  it.each(["pbf", "xml", "opl"])("keeps coordinates stored only on a way from %s", async format => {
    const located = join(workDir, `located.${format === "xml" ? "osm" : format}`);
    osmiumCat(["add-locations-to-ways", input, "-f", format, "-o", located]);
    await importInto(db, located);
    await simulateRun(db.client);

    const output = nextOutput();
    await runExport({ ...optionsFor(output), input: located }, { postgres, osmium });
    const original = opl(located, "opl,locations_on_ways");
    const written = opl(output, "opl,locations_on_ways");
    expect(original.some(line => /^(n2|n4) /.test(line))).toBe(false);
    expect(original.find(line => line.startsWith("w10 "))).toContain(
      " Nn2x-73.61y45.51,n4x-73.6y45.53",
    );
    expect(written.map(fieldsWithoutTags)).toEqual(original.map(fieldsWithoutTags));
    expect(written.find(line => line.startsWith("w10 "))).toContain("name:en=Ulitsa");
    expect(Object.values(fileHeader(output).option)).toContain("LocationsOnWays");
  });

  it("exports ordinary XML with reference-only ways as ordinary PBF", async () => {
    const output = nextOutput();
    await runExport({ ...optionsFor(output), input: FIXTURE }, { postgres, osmium });
    expect(opl(output).map(fieldsWithoutTags)).toEqual(opl(FIXTURE).map(fieldsWithoutTags));
    expect(Object.values(fileHeader(output).option)).not.toContain("LocationsOnWays");
  });

  it("reads all of osmium's output even when osmium ends before the first row arrives", async () => {
    const slowStart: PostgresAdapter["openExportSnapshot"] = async () => {
      const snapshot = await postgres.openExportSnapshot();
      return {
        ...snapshot,
        readNamedFeatures: async function* () {
          await new Promise(resolve => setTimeout(resolve, 500));
          yield* snapshot.readNamedFeatures();
        },
      };
    };
    const output = nextOutput();
    const summary = await runExport(optionsFor(output), {
      postgres: { lockExport: postgres.lockExport, openExportSnapshot: slowStart },
      osmium,
    });
    expect(summary).toMatchObject({ objects: 7, changed: 4 });
  }, 60_000);

  it("adds only the plain keys of the file's own markers when features has no new names", async () => {
    await importInto(db, input);
    const output = nextOutput();
    const summary = await runExport(optionsFor(output), { postgres, osmium });
    expect(summary).toMatchObject({ objects: 7, changed: 1, added: 0, plain: 1 });
    const original = opl(input);
    const written = opl(output);
    for (const [index, line] of written.entries()) {
      if (index !== 4) expect(line).toBe(original[index]);
    }
    expect(written[4]).toBe(`${original[4].replace(" x-73.6", ",name:en=Mount%20%Royal x-73.6")}`);
  }, 60_000);

  const expectNoOutput = (output: string) => {
    expect(existsSync(output)).toBe(false);
    expect(existsSync(`${output}.tmp`)).toBe(false);
  };

  it("refuses an incomplete set of embedded way coordinates without publishing a file", async () => {
    const partial = join(workDir, "partial.osm");
    writeFileSync(
      partial,
      readFileSync(FIXTURE, "utf8").replace(
        '<nd ref="4"/>',
        '<nd ref="4" lon="-73.6" lat="45.53"/>',
      ),
    );
    await importInto(db, partial);
    const output = nextOutput();
    await expect(
      runExport({ ...optionsFor(output), input: partial }, { postgres, osmium }),
    ).rejects.toThrow("Way W10 has a node reference without embedded coordinates");
    expectNoOutput(output);
  });

  it("reports an unfinished run before scanning XML ways", async () => {
    await postgres.createCheckpointTable();
    await postgres.saveCheckpoint(
      { osmType: "W", osmId: 10 },
      { includePoi: false, targetLangs: null },
      {},
      {},
    );
    const xml = join(workDir, "invalid-way.osm");
    writeFileSync(
      xml,
      '<osm version="0.6"><node id="1" lat="0" lon="0"/><way id="invalid"/></osm>',
    );
    const output = nextOutput();
    await expect(
      runExport({ ...optionsFor(output), input: xml }, { postgres, osmium }),
    ).rejects.toThrow(
      "A run is unfinished: its checkpoint in osm_transliterator_checkpoint is at W10, " +
        "so features holds only part of the names. Rerun the same osm-transliterator command " +
        "to finish the run, then export.",
    );
    expectNoOutput(output);
    await postgres.deleteCheckpoint();
  });

  it("refuses a file whose tags differ from features, and writes nothing", async () => {
    await db.client.query(
      `UPDATE features SET tags = tags || '{"place": "city"}' WHERE osm_type = 'N' AND osm_id = 1`,
    );
    const output = nextOutput();
    const error = await runExport(optionsFor(output), { postgres, osmium }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(FileMismatchError);
    expect((error as Error).message).toMatch(
      /^N1 differs between the input file and features: place is "town" in the file but "city" in features\./,
    );
    expectNoOutput(output);
  });

  it("refuses a feature that is not in the file", async () => {
    await db.client.query(
      `INSERT INTO features (osm_type, osm_id, tags) VALUES ('W', 11, '{"name": "x", "name:fr:x-translit": "x"}')`,
    );
    const output = nextOutput();
    await expect(runExport(optionsFor(output), { postgres, osmium })).rejects.toThrow(
      /^W11 is in features but not in the input file\./,
    );
    expectNoOutput(output);
  });

  it("refuses a file of another date", async () => {
    await db.client.query(
      `UPDATE osm2pgsql_properties SET value = '2026-12-05T00:00:00Z' WHERE property = 'current_timestamp'`,
    );
    const output = nextOutput();
    await expect(runExport(optionsFor(output), { postgres, osmium })).rejects.toThrow(
      new FileMismatchError(
        "The input file holds data of a different date from features, so it is not the file osm2pgsql imported.\n" +
          "  input file (newest object):                         2026-12-04T21:19:52Z\n" +
          "  features (osm2pgsql_properties current_timestamp): 2026-12-05T00:00:00Z",
      ),
    );
    expectNoOutput(output);
  });

  it("refuses a file that is not sorted", async () => {
    const xml = readFileSync(FIXTURE, "utf8");
    const nodeFour = /\n {2}<node id="4"[^\n]*\/>/.exec(xml)?.[0] ?? "";
    const swapped = xml.replace(nodeFour, "").replace("\n  <way id=", `${nodeFour}\n  <way id=`);
    const unsortedXml = join(workDir, "unsorted.osm");
    writeFileSync(unsortedXml, swapped);
    const unsorted = join(workDir, "unsorted.osm.pbf");
    osmiumCat(["cat", unsortedXml, "-o", unsorted, "-O"]);
    const output = nextOutput();
    await expect(
      runExport({ ...optionsFor(output), input: unsorted }, { postgres, osmium }),
    ).rejects.toThrow(/^The input file is not sorted by type and ID \(N4 comes after N5\)/);
    expectNoOutput(output);
  });

  it("refuses a history file", async () => {
    const history = join(workDir, "region.osh.pbf");
    osmiumCat(["cat", FIXTURE, "-o", history, "-O"]);
    await expect(
      runExport({ ...optionsFor(nextOutput()), input: history }, { postgres, osmium }),
    ).rejects.toThrow(/is a history file/);
  });

  it("refuses a missing input file, an existing output and a leftover temporary file", async () => {
    await expect(
      runExport(
        { ...optionsFor(nextOutput()), input: join(workDir, "none.osm.pbf") },
        {
          postgres,
          osmium,
        },
      ),
    ).rejects.toThrow(UsageError);
    await expect(runExport(optionsFor(input), { postgres, osmium })).rejects.toThrow(
      /already exists: choose another name, or delete it first$/,
    );
    await expect(
      runExport(optionsFor(join(workDir, "missing", "out.osm.pbf")), { postgres, osmium }),
    ).rejects.toThrow(/the folder .+ does not exist$/);
    await expect(
      runExport(optionsFor(join(input, "out.osm.pbf")), { postgres, osmium }),
    ).rejects.toThrow(/region\.osm\.pbf is not a folder$/);
    const output = nextOutput();
    writeFileSync(`${output}.tmp`, "keep me");
    await expect(runExport(optionsFor(output), { postgres, osmium })).rejects.toThrow(
      /\.tmp already exists, probably left behind by an export that was stopped at once/,
    );
    expect(readFileSync(`${output}.tmp`, "utf8")).toBe("keep me");
    expect(existsSync(output)).toBe(false);
    rmSync(`${output}.tmp`);
  });

  it("checks the run lock before scanning OPL ways and keeps runs out while exporting", async () => {
    const other = createPostgresAdapter({ dbUrl: db.url });
    try {
      const runLock = await other.lockRun();
      expect(runLock.acquired).toBe(true);
      const invalidOpl = join(workDir, "invalid-way.opl");
      writeFileSync(invalidOpl, "n1 x0 y0\nw2 Nninvalid\n");
      const output = nextOutput();
      await expect(
        runExport({ ...optionsFor(output), input: invalidOpl }, { postgres, osmium }),
      ).rejects.toThrow(
        /^Another osm-transliterator run, export or country grid load is already working on this database \(PostgreSQL backend pid \d+\)\./,
      );
      expectNoOutput(output);
      if (runLock.acquired) await runLock.release();
      const first = await postgres.lockExport();
      const second = await other.lockExport();
      expect([first.acquired, second.acquired]).toEqual([true, true]);
      const blocked = await other.lockRun();
      expect(blocked.acquired).toBe(false);
      if (first.acquired) await first.release();
      if (second.acquired) await second.release();
      const free = await other.lockRun();
      expect(free.acquired).toBe(true);
      if (free.acquired) await free.release();
    } finally {
      await other.close();
    }
  });

  it("stops on the stop signal, without leaving any file", async () => {
    const reading = new PassThrough();
    const stalled: OsmiumAdapter = {
      ...osmium,
      startReader: (_input, signal) => ({
        stdout: reading,
        done: new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("reader ended")), {
            once: true,
          });
        }),
      }),
    };
    reading.write(`${opl(input)[0]}\n`);
    const stopping = new AbortController();
    const output = nextOutput();
    const exporting = runExport(optionsFor(output), {
      postgres,
      osmium: stalled,
      stopSignal: stopping.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(existsSync(`${output}.tmp`)).toBe(true);
    const reason = new Error("Stopped by SIGINT");
    stopping.abort(reason);
    await expect(exporting).rejects.toBe(reason);
    expectNoOutput(output);
    const free = await postgres.lockRun();
    expect(free.acquired).toBe(true);
    if (free.acquired) await free.release();
  });

  it("stops the reader when the writer cannot be started", async () => {
    let readerDone: Promise<void> | undefined;
    const broken: OsmiumAdapter = {
      ...osmium,
      startReader: (...args) => {
        const reader = osmium.startReader(...args);
        readerDone = reader.done;
        return reader;
      },
      startWriter: () => {
        throw new Error("cannot start the writer");
      },
    };
    const output = nextOutput();
    await expect(runExport(optionsFor(output), { postgres, osmium: broken })).rejects.toThrow(
      "cannot start the writer",
    );
    await expect(readerDone).rejects.toThrow();
    expectNoOutput(output);
  });

  it("reports progress during the first database check and stops reporting if it fails", async () => {
    const lines: string[] = [];
    const failure = new Error("could not connect");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await expect(
        runExport(optionsFor(nextOutput()), {
          postgres: {
            ...postgres,
            lockExport: async () => {
              vi.advanceTimersByTime(29_999);
              expect(lines).toEqual([]);
              vi.advanceTimersByTime(30_001);
              throw failure;
            },
          },
          osmium,
          progress: line => lines.push(line),
        }),
      ).rejects.toBe(failure);
      vi.advanceTimersByTime(60_000);
      expect(lines).toEqual([
        "Progress: acquiring the shared run lock",
        "Progress: acquiring the shared run lock",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["xml", "opl"])("reports the %s way scan and then the copy counts", async format => {
    const source = format === "xml" ? FIXTURE : join(workDir, "progress.opl");
    if (format === "opl") osmiumCat(["cat", FIXTURE, "-o", source]);
    const lines: string[] = [];
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await runExport(
        { ...optionsFor(nextOutput()), input: source },
        {
          postgres,
          osmium: {
            ...osmium,
            hasLocationsOnWays: (...args) => {
              const scanning = osmium.hasLocationsOnWays(...args);
              vi.advanceTimersByTime(29_999);
              expect(lines).toEqual([]);
              vi.advanceTimersByTime(30_001);
              return scanning;
            },
            startWriter: (...args) => {
              const writer = osmium.startWriter(...args);
              writer.stdin?.once("finish", () => vi.advanceTimersByTime(30_000));
              return writer;
            },
          },
          progress: line => lines.push(line),
        },
      );
      vi.advanceTimersByTime(60_000);
      expect(lines).toEqual([
        "Progress: scanning ways for embedded coordinates",
        "Progress: scanning ways for embedded coordinates",
        "Progress: 7 objects copied (now at relations), 4 of them with new names so far",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports progress while it copies", async () => {
    const lines: string[] = [];
    const reading = new PassThrough();
    const slow: OsmiumAdapter = {
      ...osmium,
      startReader: (...args) => {
        const real = osmium.startReader(...args);
        real.stdout.pipe(reading, { end: false });
        real.stdout.once("end", () => setTimeout(() => reading.end(), 250));
        return { stdout: reading, done: real.done };
      },
    };
    const output = nextOutput();
    await runExport(optionsFor(output), {
      postgres,
      osmium: slow,
      progress: line => lines.push(line),
      progressIntervalMs: 50,
    });
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.at(-1)).toBe(
      "Progress: 7 objects copied (now at relations), 4 of them with new names so far",
    );
  });
});
