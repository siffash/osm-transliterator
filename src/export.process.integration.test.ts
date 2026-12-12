import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { throwawayDatabases, type ThrowawayDatabase } from "../test/throwaway-db";
import { createPostgresAdapter } from "./adapter/postgres";

const CLI = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../test/fixtures/export.osm", import.meta.url));
const LUA_CONFIG = fileURLToPath(new URL("../import/features.lua", import.meta.url));
const SLOW_OSMIUM_DIR = fileURLToPath(new URL("../test/fixtures/slow-osmium", import.meta.url));
const PROCESS_TIMEOUT_MS = 60_000;

type CliResult = { code: number | null; signal: string | null; stdout: string; stderr: string };

const runCli = (
  args: string[],
  env: typeof process.env = process.env,
  onSpawn: (child: ChildProcess) => void = () => undefined,
): Promise<CliResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    onSpawn(child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", chunk => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), PROCESS_TIMEOUT_MS);
    child.on("error", reject);
    child.on("exit", () => clearTimeout(timer));
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });

const databases = throwawayDatabases("osmt_export_process");

let workDir: string;
let input: string;
let db: ThrowawayDatabase;
let outputCount = 0;

const nextOutput = (): string => join(workDir, `out-${++outputCount}.osm.pbf`);

const exportArgs = (output: string, dbUrl = db.url): string[] => [
  "export",
  "--db-url",
  dbUrl,
  "--input",
  input,
  "--output",
  output,
];

const waitFor = async (check: () => boolean, timeoutMs = 20_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "osmt-export-process-"));
  input = join(workDir, "region.osm.pbf");
  execFileSync("osmium", ["cat", FIXTURE, "-o", input]);
  db = await databases.create("source");
}, 60_000);

afterAll(async () => {
  await databases.dropAll();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.client.query(
    "DROP TABLE IF EXISTS features, osm2pgsql_properties, osm_transliterator_checkpoint",
  );
  execFileSync(
    "osm2pgsql",
    ["-O", "flex", "-S", LUA_CONFIG, "--slim", "--drop", "-d", db.name, input],
    { stdio: "pipe" },
  );
  await db.client.query(
    `UPDATE features SET tags = tags || '{"name:ru:x-translit": "Сен-Жером"}' WHERE osm_type = 'N' AND osm_id = 1`,
  );
}, 60_000);

describe("osm-transliterator export, as a process", () => {
  it("writes the file, prints the summary and exits 0", async () => {
    const output = nextOutput();
    const result = await runCli(exportArgs(output));
    expect(result).toEqual({
      code: 0,
      signal: null,
      stdout:
        `Wrote ${output}\n` +
        "Objects copied: 7\n" +
        "Features with new names: 2\n" +
        "Name tags added: 1\n" +
        "Plain name tags added: 2\n",
      stderr: "",
    });
    expect(existsSync(output)).toBe(true);
  });

  it("exits 2 for a flag error, pointing to the export usage", async () => {
    const result = await runCli(["export", "--input", input]);
    expect(result).toMatchObject({
      code: 2,
      stdout: "",
      stderr:
        "Error: Missing required flag --db-url\nRun osm-transliterator export --help to see the usage.\n",
    });
  });

  it("blocks a partial export after the first batch is written and allows it after resume", async () => {
    const postgres = createPostgresAdapter({ dbUrl: db.url });
    const args = [
      "--db-url",
      db.url,
      "--target-langs",
      "de",
      "--batch-size",
      "1",
      "--concurrency",
      "1",
    ];
    const output = nextOutput();
    try {
      await postgres.createCheckpointTable();
      await db.client.query(`ALTER TABLE osm_transliterator_checkpoint
        ADD CONSTRAINT fail_progress_save CHECK (counts->>'processed' = '0')`);

      const failed = await runCli(args);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("fail_progress_save");
      const { rows } = await db.client.query(
        "SELECT osm_type, osm_id FROM features WHERE tags ? 'name:de:x-translit'",
      );
      expect(rows).toEqual([{ osm_type: "N", osm_id: "1" }]);
      expect(await postgres.readCheckpoint()).toMatchObject({
        position: null,
        counts: { processed: 0 },
      });

      const refused = await runCli(exportArgs(output));
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("before the first feature");
      expect(existsSync(output)).toBe(false);
      expect(existsSync(`${output}.tmp`)).toBe(false);
      expect((await runCli([...args, "--include-poi"])).code).toBe(2);

      await db.client.query(
        "ALTER TABLE osm_transliterator_checkpoint DROP CONSTRAINT fail_progress_save",
      );
      const resumed = await runCli(args);
      expect(resumed.code).toBe(0);
      expect(resumed.stdout).toContain("Features processed: 4\n");
      expect(await postgres.readCheckpoint()).toBeUndefined();
      expect((await runCli(exportArgs(output))).code).toBe(0);
      const tags = execFileSync("osmium", ["getid", "-f", "opl", output, "w10"], {
        encoding: "utf8",
      });
      expect(tags).toContain("name:de=");
    } finally {
      await postgres.close();
    }
  });

  it("exits 1 when the file does not match features", async () => {
    await db.client.query(
      `UPDATE features SET tags = tags || '{"place": "city"}' WHERE osm_type = 'N' AND osm_id = 1`,
    );
    const output = nextOutput();
    const result = await runCli(exportArgs(output));
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^Error: N1 differs between the input file and features/);
    expect(existsSync(output)).toBe(false);
  });

  it("exits 3 when the database cannot be reached", async () => {
    const output = nextOutput();
    const result = await runCli(exportArgs(output, "postgresql://127.0.0.1:1/osm"));
    expect(result.code).toBe(3);
    expect(result.stderr).toMatch(
      /\nThis looks temporary: rerun the same command later\. No output file was written\.\n$/,
    );
    expect(existsSync(output)).toBe(false);
  });

  it("exits 1 and says how to install osmium when it is missing", async () => {
    const output = nextOutput();
    const result = await runCli(exportArgs(output), { ...process.env, PATH: workDir });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(
      /^Error: osmium \(osmium-tool\) is not installed, or not on PATH\. .*brew install osmium-tool/,
    );
  });

  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    it(`stops on ${signal} with exit ${code}, leaving no file behind`, async () => {
      const output = nextOutput();
      const env = {
        ...process.env,
        OSMIUM_REAL: execFileSync("which", ["osmium"], { encoding: "utf8" }).trim(),
        PATH: [SLOW_OSMIUM_DIR, dirname(process.execPath), process.env.PATH].join(delimiter),
      };
      const result = await runCli(exportArgs(output), env, child => {
        void waitFor(() => existsSync(`${output}.tmp`)).then(async () => {
          await new Promise(resolve => setTimeout(resolve, 500));
          child.kill(signal);
        });
      });
      expect(result.code).toBe(code);
      expect(result.stdout).toBe("");
      const again = signal === "SIGINT" ? "Press Ctrl+C" : `Send ${signal}`;
      expect(result.stderr).toBe(
        `Got ${signal}: stopping the export without writing the output file. ${again} again to stop at once.\n` +
          `Stopped by ${signal}: no output file was written.\n`,
      );
      expect(existsSync(output)).toBe(false);
      expect(existsSync(`${output}.tmp`)).toBe(false);
      const postgres = createPostgresAdapter({ dbUrl: db.url });
      try {
        const lock = await postgres.lockRun();
        expect(lock.acquired).toBe(true);
        if (lock.acquired) await lock.release();
      } finally {
        await postgres.close();
      }
    });
  }
});
