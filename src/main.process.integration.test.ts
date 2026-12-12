import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  featuresTableOid,
  insertFeatures,
  readAllTags,
  readCheckpointRows,
  resetDatabase,
  type ThrowawayDatabase,
  throwawayDatabases,
} from "../test/throwaway-db";
import { readInstalledPackages } from "./adapter/installed-packages";
import { createPostgresAdapter, LOCATOR_APPLICATION, LOCK_APPLICATION } from "./adapter/postgres";
import { formatVersion } from "./main";

const CLI = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const PROCESS_TIMEOUT_MS = 60_000;

const FAILING_TRANSLITERATE = fileURLToPath(
  new URL("../test/fixtures/failing-transliterate/register.mjs", import.meta.url),
);
const GATED_TRANSLITERATE = fileURLToPath(
  new URL("../test/fixtures/gated-transliterate/register.mjs", import.meta.url),
);
const WORKER_EXITS = fileURLToPath(
  new URL("../test/fixtures/worker-exits/register.mjs", import.meta.url),
);
const PROMPT_EXIT_MS = 3_000;

type CliResult = {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  msFromLastOutputToExit: number;
};

type Gate = { text: string; dir: string };

const runCli = (
  args: string[],
  nodeOptions: string[] = [],
  onSpawn: (child: ChildProcess) => void = () => undefined,
  gate?: Gate,
): Promise<CliResult> =>
  new Promise((resolve, reject) => {
    const env = gate
      ? { ...process.env, OSMT_GATE_TEXT: gate.text, OSMT_GATE_DIR: gate.dir }
      : process.env;
    const gated = gate ? ["--import", GATED_TRANSLITERATE] : [];
    const child = spawn(process.execPath, [...gated, ...nodeOptions, CLI, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    onSpawn(child);
    let stdout = "";
    let stderr = "";
    let lastOutputAt = Date.now();
    child.stdout.setEncoding("utf8").on("data", chunk => {
      stdout += chunk;
      lastOutputAt = Date.now();
    });
    child.stderr.setEncoding("utf8").on("data", chunk => {
      stderr += chunk;
      lastOutputAt = Date.now();
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), PROCESS_TIMEOUT_MS);
    child.on("error", reject);
    child.on("exit", () => clearTimeout(timer));
    child.on("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr, msFromLastOutputToExit: Date.now() - lastOutputAt });
    });
  });

const databases = throwawayDatabases("osmt_cli_process");

let db: ThrowawayDatabase;
let gateDir: string;

const gateAt = (text: string): Gate => ({ text, dir: gateDir });

const gateReached = async (): Promise<void> => {
  const deadline = Date.now() + PROCESS_TIMEOUT_MS;
  while (!existsSync(join(gateDir, "reached"))) {
    if (Date.now() > deadline) throw new Error("the run never reached the gate");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

const openGate = (): void => writeFileSync(join(gateDir, "release"), "");

beforeAll(async () => {
  db = await databases.create("main");
}, 60_000);

afterAll(async () => {
  await databases.dropAll();
}, 60_000);

beforeEach(async () => {
  gateDir = mkdtempSync(join(tmpdir(), "osmt-gate-"));
  await resetDatabase(db.client);
  await db.client.query(
    `CREATE TABLE country_osm_grid (country_code varchar(2), area double precision, geometry geometry)`,
  );
  await insertFeatures(db.client, [
    {
      osmType: "N",
      osmId: 1,
      tags: { place: "village", name: "Lakeview" },
      point: { lat: 45.5, lon: -73.5 },
    },
  ]);
});

afterEach(() => {
  rmSync(gateDir, { recursive: true, force: true });
});

const cliArgs = () => ["--db-url", db.url, "--target-langs", "de,ru", "--batch-size", "1"];

const VILLAGE_NAMES = ["Lakeview", "Oakridge", "Riverside", "Pinecrest", "Fairfield", "Elmwood"];

const village = (osmId: number) => ({
  osmType: "N" as const,
  osmId,
  tags: { place: "village", name: VILLAGE_NAMES[osmId - 1] },
  point: { lat: 45.5, lon: -73.5 + osmId / 100 },
});

const SIX_VILLAGES = [2, 3, 4, 5, 6].map(village);

const SQUARE = "ST_GeomFromText('POLYGON((-74 45, -73 45, -73 46, -74 46, -74 45))', 4326)";

const BOWTIE = "ST_GeomFromText('POLYGON((-80 40, -79 41, -79 40, -80 41, -80 40))', 4326)";

const insertBoundary = async (osmId: number, tags: Record<string, string>, geometry: string) => {
  await db.client.query(
    `INSERT INTO features (osm_type, osm_id, tags, geom) VALUES ('R', $1, $2, ${geometry})`,
    [osmId, { type: "boundary", boundary: "administrative", ...tags }],
  );
};

describe("the built CLI as a child process", () => {
  it.each([
    ["SIGINT", 130, "Press Ctrl+C again"],
    ["SIGTERM", 143, "Send SIGTERM again"],
  ] as const)(
    "on %s, finishes the commit under way, saves the position, prints the summary and exits with code %i",
    async (signal, exitCode, again) => {
      await insertFeatures(db.client, SIX_VILLAGES);
      const result = await runCli(
        cliArgs(),
        [],
        child => {
          void gateReached().then(() => {
            child.kill(signal);
            setTimeout(openGate, 300);
          });
        },
        gateAt("Oakridge"),
      );
      expect(result.signal).toBeNull();
      expect(result.code).toBe(exitCode);
      expect(result.msFromLastOutputToExit).toBeLessThan(PROMPT_EXIT_MS);
      expect(result.stderr).toBe(
        `Got ${signal}: stopping once the current feature is done and the position is saved, ` +
          `then printing the summary. ${again} to stop at once (the position saved last is kept).\n`,
      );
      expect(result.stdout).toMatch(
        /^Stopped before the end: the counts below cover the work up to the saved position\. Rerun the same command to resume\.\nFeatures processed: 3\nNames filled per language:\n {2}de: 3\n {2}ru: 3\n/,
      );
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N3" }]);
      const tags = await readAllTags(db.client);
      expect(tags.N3["name:de:x-translit"]).toBe("Riverside");
      expect(tags.N4["name:de:x-translit"]).toBeUndefined();

      const resumed = await runCli(cliArgs());
      expect(resumed.code).toBe(0);
      expect(resumed.stdout).toMatch(
        /^Resumed run: the counts below include the work saved before the resume\.\nFeatures processed: 6\nNames filled per language:\n {2}de: 6\n {2}ru: 6\n/,
      );
      expect(await readCheckpointRows(db.client)).toEqual([]);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "saves the data date, the features table, the country grid and the installed packages with each checkpoint",
    async () => {
      await insertFeatures(db.client, SIX_VILLAGES);
      const result = await runCli(
        cliArgs(),
        [],
        child => {
          void gateReached().then(() => {
            child.kill("SIGINT");
            setTimeout(openGate, 300);
          });
        },
        gateAt("Oakridge"),
      );
      expect(result.code).toBe(130);
      const { rows } = await db.client.query<{ inputs: Record<string, unknown> }>(
        `SELECT inputs FROM osm_transliterator_checkpoint`,
      );
      const ownVersion = (
        JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
          version: string;
        }
      ).version;
      expect(rows).toHaveLength(1);
      expect(rows[0].inputs).toMatchObject({
        dataDate: "2026-12-04T21:19:52Z",
        featuresTable: await featuresTableOid(db.client),
        countryGrid: Number(
          (
            await db.client.query<{ oid: string }>(
              `SELECT 'country_osm_grid'::regclass::oid AS oid`,
            )
          ).rows[0].oid,
        ),
      });
      expect(rows[0].inputs.packages).toEqual(
        expect.arrayContaining([
          `osm-transliterator@${ownVersion}`,
          expect.stringMatching(/^transliterate-any-to-any@\d/),
        ]),
      );
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "stops at once on a second Ctrl+C while it waits for a commit, keeping the position saved last",
    async () => {
      await insertFeatures(db.client, SIX_VILLAGES);
      const result = await runCli(
        cliArgs(),
        [],
        child => {
          void gateReached().then(async () => {
            child.kill("SIGINT");
            await new Promise(resolve => setTimeout(resolve, 500));
            child.kill("SIGINT");
          });
        },
        gateAt("Oakridge"),
      );
      expect(result.signal).toBe("SIGINT");
      expect(result.code).toBeNull();
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/^Got SIGINT: stopping once/);
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N1" }]);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "exits with code 2 when the flags differ from the saved checkpoint, processing no feature",
    async () => {
      const postgres = createPostgresAdapter({ dbUrl: db.url });
      try {
        await postgres.createCheckpointTable();
        await postgres.saveCheckpoint(
          { osmType: "N", osmId: 1 },
          { includePoi: true, targetLangs: ["de", "ru"] },
          null,
          null,
        );
      } finally {
        await postgres.close();
      }
      const result = await runCli(cliArgs());
      expect(result.signal).toBeNull();
      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(
        /^Error: The saved checkpoint .* was made with different flags\./,
      );
      expect(result.stdout).toBe("");
      expect(await readCheckpointRows(db.client)).toHaveLength(1);
      expect((await readAllTags(db.client)).N1).toEqual({ place: "village", name: "Lakeview" });
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "takes the region language from a boundary polygon in features, and the country from country_osm_grid",
    async () => {
      await insertBoundary(
        10,
        { admin_level: "4", name: "Seeland", default_language: "de" },
        SQUARE,
      );
      await insertBoundary(
        20,
        { admin_level: "2", name: "Kanada", "ISO3166-1": "CA", default_language: "en" },
        "NULL",
      );
      await db.client.query(`INSERT INTO country_osm_grid VALUES ('ca', 1, ${SQUARE})`);
      const result = await runCli(cliArgs());
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain("without a country boundary");
      const tags = (await readAllTags(db.client)).N1;
      expect(tags["name:de:x-translit"]).toBe("Lakeview");
      expect(tags["name:ru:x-translit"]).toBeDefined();
      expect(tags["name:ru:x-translit"]).not.toBe("Лейквью");
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "warns when the database has no country_osm_grid, and still finishes",
    async () => {
      await db.client.query("DROP TABLE country_osm_grid");
      const result = await runCli(cliArgs());
      expect(result.code).toBe(0);
      expect(result.stderr).toBe(
        "This database has no country_osm_grid table, so a feature outside every complete country " +
          "boundary in features gets no country. Load it with osm-transliterator load-country-grid " +
          "(README, Setup step 3).\n",
      );
      expect(result.stdout).toMatch(/\nFeatures without a country boundary: 1\n$/);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "warns about a boundary with an invalid shape and counts the features without a country",
    async () => {
      await insertBoundary(30, { admin_level: "8", name: "Bowtie" }, BOWTIE);
      const result = await runCli(cliArgs());
      expect(result.code).toBe(0);
      expect(result.stderr).toBe(
        "Boundaries left out of the region lookup, as their shape in features is invalid: R30\n",
      );
      expect(result.stdout).toMatch(/\nFeatures without a country boundary: 1\n$/);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "exits with code 3 when the database cannot be reached, saying a rerun resumes",
    async () => {
      const args = cliArgs();
      args[1] = "postgresql://127.0.0.1:1/osm";
      const result = await runCli(args);
      expect(result.signal).toBeNull();
      expect(result.code).toBe(3);
      expect(result.stderr).toMatch(/^Error: .*ECONNREFUSED/);
      expect(result.stderr).toMatch(
        /\nThis looks temporary: rerun the same command later; it continues from the last saved position, if there is one\.\n$/,
      );
      expect(result.stdout).toBe("");
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "exits by itself with code 0 after a clean finish",
    async () => {
      const result = await runCli(cliArgs());
      expect(result.stderr).toBe("");
      expect(result.signal).toBeNull();
      expect(result.code).toBe(0);
      expect(result.msFromLastOutputToExit).toBeLessThan(PROMPT_EXIT_MS);
      expect(result.stdout).toContain("Names filled per language:");
      expect(result.stdout).toContain("  de: 1\n");
      expect(result.stdout).toContain("  ru: 1\n");
      expect((await readAllTags(db.client)).N1["name:de:x-translit"]).toBe("Lakeview");
      expect(await readCheckpointRows(db.client)).toEqual([]);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "closes its worker pool and exits by itself with code 0 at --concurrency 2",
    async () => {
      const result = await runCli([...cliArgs(), "--concurrency", "2"]);
      expect(result.stderr).toBe("");
      expect(result.signal).toBeNull();
      expect(result.code).toBe(0);
      expect(result.msFromLastOutputToExit).toBeLessThan(PROMPT_EXIT_MS);
      expect(result.stdout).toContain("  de: 1\n");
      expect(result.stdout).toContain("  ru: 1\n");
      expect((await readAllTags(db.client)).N1["name:ru:x-translit"]).toBe("Лейквью");
      expect(await readCheckpointRows(db.client)).toEqual([]);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "uses no worker thread at --concurrency 1",
    async () => {
      const result = await runCli([...cliArgs(), "--concurrency", "1"], ["--import", WORKER_EXITS]);
      expect(result.stderr).toBe("");
      expect(result.signal).toBeNull();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("  ru: 1\n");
      expect((await readAllTags(db.client)).N1["name:ru:x-translit"]).toBe("Лейквью");
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "stops with code 1 when a worker fails, and still closes the pool",
    async () => {
      const result = await runCli([...cliArgs(), "--concurrency", "4"], ["--import", WORKER_EXITS]);
      expect(result.signal).toBeNull();
      expect(result.code).toBe(1);
      expect(result.msFromLastOutputToExit).toBeLessThan(PROMPT_EXIT_MS);
      expect(result.stderr).toBe("Error: A transliteration worker failed: it exited with code 3\n");
      expect(result.stdout).toBe("");
      const tags = (await readAllTags(db.client)).N1;
      expect(tags["name:de:x-translit"]).toBeUndefined();
      expect(tags["name:ru:x-translit"]).toBeUndefined();
      expect(await readCheckpointRows(db.client)).toHaveLength(1);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "survives a dropped idle database connection instead of crashing",
    async () => {
      await insertFeatures(db.client, [village(2)]);
      let terminated = 0;
      const result = await runCli(
        cliArgs(),
        [],
        () => {
          void gateReached().then(async () => {
            const { rows } = await db.client.query<{ terminated: boolean }>(
              `SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
               WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'idle'
                 AND application_name NOT IN ($1, $2)`,
              [LOCK_APPLICATION, LOCATOR_APPLICATION],
            );
            terminated += rows.filter(row => row.terminated).length;
            await new Promise(resolve => setTimeout(resolve, 300));
            openGate();
          });
        },
        gateAt("Oakridge"),
      );
      expect(terminated).toBeGreaterThan(0);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("  de: 2\n");
      expect(await readCheckpointRows(db.client)).toEqual([]);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "reports a transliteration error on stderr, counts it in the summary and still exits with code 0",
    async () => {
      const result = await runCli(cliArgs(), ["--import", FAILING_TRANSLITERATE]);
      expect(result.signal).toBeNull();
      expect(result.code).toBe(0);
      const errorLines = result.stderr.split("\n").filter(line => line.includes("N1"));
      expect(errorLines.length).toBeGreaterThan(0);
      for (const line of errorLines) {
        expect(line).toContain("en->ru");
        expect(line).toContain("Lakeview");
        expect(line).toContain("injected failure for Lakeview");
      }
      expect(result.stdout).not.toContain("injected failure");
      expect(result.stdout).toContain("  de: 1\n");
      expect(result.stdout).toContain("  ru: 0\n");
      expect(result.stdout).toContain("  names whose transliteration failed: 1\n");
      expect(result.stdout).toContain("Failed transliterations per language pair:\n  en->ru: 1\n");
      const tags = (await readAllTags(db.client)).N1;
      expect(tags["name:de:x-translit"]).toBe("Lakeview");
      expect(tags["name:ru:x-translit"]).toBeUndefined();
      expect(await readCheckpointRows(db.client)).toEqual([]);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );
});

describe("--version of the built command", () => {
  it("lists the same packages as a run records, and exits 0", async () => {
    const result = await runCli(["--version"]);
    expect(result).toMatchObject({
      code: 0,
      stdout: formatVersion(readInstalledPackages()),
      stderr: "",
    });
  });
});
