import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  featuresTableOid,
  insertFeatures,
  NOMINATIM_SETUP_DATA_DATE,
  readAllTags,
  readCheckpointRows,
  resetDatabase,
  type ThrowawayDatabase,
  throwawayDatabases,
} from "../test/throwaway-db";
import { createPostgresAdapter } from "./adapter/postgres";

const CLI = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const PROCESS_TIMEOUT_MS = 60_000;

type Reply = { status: number; body: unknown };

const FAILING_TRANSLITERATE = fileURLToPath(
  new URL("../test/fixtures/failing-transliterate/register.mjs", import.meta.url),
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

const runCli = (
  args: string[],
  nodeOptions: string[] = [],
  onSpawn: (child: ChildProcess) => void = () => undefined,
): Promise<CliResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeOptions, CLI, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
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
let server: Server;
let nominatimUrl: string;
let reply: (path: string) => Reply | Promise<Reply>;
let statusReply: () => Reply | Promise<Reply>;
const requests: string[] = [];
const statusRequests: string[] = [];

const STATUS_OK: Reply = {
  status: 200,
  body: { status: 0, message: "OK", data_updated: NOMINATIM_SETUP_DATA_DATE },
};

beforeAll(async () => {
  db = await databases.create("main");
  server = createServer(async (request, response) => {
    const url = request.url ?? "";
    const path = new URL(url, "http://localhost").pathname;
    if (path === "/status") {
      statusRequests.push(url);
      const answer = await statusReply();
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(JSON.stringify(answer.body));
      return;
    }
    requests.push(url);
    let answer: Reply;
    try {
      answer = await reply(path);
    } catch (error) {
      answer = { status: 500, body: { error: String(error) } };
    }
    response.writeHead(answer.status, { "content-type": "application/json" });
    response.end(JSON.stringify(answer.body));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  nominatimUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  await new Promise(resolve => server?.close(resolve));
  await databases.dropAll();
}, 60_000);

beforeEach(async () => {
  requests.length = 0;
  statusRequests.length = 0;
  statusReply = () => STATUS_OK;
  await resetDatabase(db.client);
  await insertFeatures(db.client, [
    {
      osmType: "N",
      osmId: 1,
      tags: { place: "village", name: "Lakeview" },
      point: { lat: 45.5, lon: -73.5 },
    },
  ]);
});

const NO_DATA: Reply = { status: 200, body: { error: "Unable to geocode" } };

const cliArgs = () => [
  "--db-url",
  db.url,
  "--nominatim-url",
  nominatimUrl,
  "--target-langs",
  "de,ru",
  "--batch-size",
  "1",
];

const village = (osmId: number, name: string) => ({
  osmType: "N" as const,
  osmId,
  tags: { place: "village", name },
  point: { lat: 45.5, lon: -73.5 + osmId / 100 },
});

const never = new Promise<never>(() => {});

describe("the built CLI as a child process", () => {
  it.each([
    ["SIGINT", 130, "Press Ctrl+C again"],
    ["SIGTERM", 143, "Send SIGTERM again"],
  ] as const)(
    "on %s, ends the Nominatim call it waits for, saves the position, prints the summary and exits with code %i",
    async (signal, exitCode, again) => {
      await insertFeatures(db.client, [village(2, "Oakridge"), village(3, "Riverside")]);
      let child: ChildProcess | undefined;
      reply = path => {
        if (path !== "/reverse") return { status: 404, body: { error: "unexpected request" } };
        if (requests.length < 2) return NO_DATA;
        if (requests.length === 2) child?.kill(signal);
        return never;
      };
      const result = await runCli(cliArgs(), [], spawned => {
        child = spawned;
      });
      expect(result.signal).toBeNull();
      expect(result.code).toBe(exitCode);
      expect(result.msFromLastOutputToExit).toBeLessThan(PROMPT_EXIT_MS);
      expect(result.stderr).toBe(
        `Got ${signal}: stopping once the current feature is done and the position is saved, ` +
          `then printing the summary. ${again} to stop at once (the position saved last is kept).\n`,
      );
      expect(result.stdout).toMatch(
        /^Stopped before the end: the counts below cover the work up to the saved position\. Rerun the same command to resume\.\nFeatures processed: 1\nNames filled per language:\n {2}de: 1\n {2}ru: 1\n/,
      );
      const located = requests.filter(url => url.startsWith("/reverse")).length;
      expect(located).toBeGreaterThanOrEqual(2);
      expect(located).toBeLessThanOrEqual(3);
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N1" }]);
      const tags = await readAllTags(db.client);
      expect(tags.N1["name:de:x-translit"]).toBe("Lakeview");
      expect(tags.N2["name:de:x-translit"]).toBeUndefined();

      requests.length = 0;
      reply = path =>
        path === "/reverse" ? NO_DATA : { status: 404, body: { error: "unexpected request" } };
      const resumed = await runCli(cliArgs());
      expect(resumed.code).toBe(0);
      expect(resumed.stdout).toMatch(
        /^Resumed run: the counts below include the work saved before the resume\.\nFeatures processed: 3\nNames filled per language:\n {2}de: 3\n {2}ru: 3\n/,
      );
      expect(requests).toHaveLength(2);
      expect(await readCheckpointRows(db.client)).toEqual([]);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "stops at once on a second Ctrl+C while it waits to save the position, keeping the one saved last",
    async () => {
      await insertFeatures(db.client, [village(2, "Oakridge")]);
      let child: ChildProcess | undefined;
      reply = path =>
        path === "/reverse" ? NO_DATA : { status: 404, body: { error: "unexpected request" } };
      statusReply = async () => {
        if (statusRequests.length < 3) return STATUS_OK;
        child?.kill("SIGINT");
        await new Promise(resolve => setTimeout(resolve, 500));
        child?.kill("SIGINT");
        return never;
      };
      const result = await runCli(cliArgs(), [], spawned => {
        child = spawned;
      });
      expect(result.signal).toBe("SIGINT");
      expect(result.code).toBeNull();
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/^Got SIGINT: stopping once/);
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N1" }]);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "prints a Nominatim failure that a retry cannot fix on stderr and exits with code 1 at once",
    async () => {
      reply = () => ({ status: 400, body: { error: { code: 400, message: "bad request" } } });
      const result = await runCli(cliArgs());
      expect(result.signal).toBeNull();
      expect(result.code).toBe(1);
      expect(requests).toHaveLength(1);
      expect(result.stderr).toMatch(
        /^Error: N1: Nominatim GET .*\/reverse\?.*HTTP 400: error code 400: bad request\n$/,
      );
      expect(result.stdout).toBe("");
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "retries Nominatim after HTTP 503, reports each retry on stderr and finishes with code 0",
    async () => {
      let failures = 2;
      reply = path => {
        if (path !== "/reverse") return { status: 404, body: { error: "unexpected request" } };
        if (failures-- > 0) return { status: 503, body: { error: "starting up" } };
        return NO_DATA;
      };
      const result = await runCli(cliArgs());
      expect(result.signal).toBeNull();
      expect(result.code).toBe(0);
      expect(requests).toHaveLength(3);
      const lines = result.stderr.trimEnd().split("\n");
      expect(lines).toHaveLength(3);
      expect(lines[0]).toMatch(
        /^Nominatim GET .*\/reverse\?.*: HTTP 503: .*; retry 1 of 10 in 1 s$/,
      );
      expect(lines[1]).toMatch(/; retry 2 of 10 in 2 s$/);
      expect(lines[2]).toMatch(/: answered on retry 2 of 10$/);
      expect(result.stdout).toContain("  de: 1\n");
      expect(await readCheckpointRows(db.client)).toEqual([]);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "exits with code 2 when the flags differ from the saved checkpoint, asking Nominatim about no feature",
    async () => {
      reply = () => NO_DATA;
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
      expect(requests).toEqual([]);
      expect(result.stderr).toMatch(
        /^Error: The saved checkpoint .* was made with different flags\./,
      );
      expect(result.stdout).toBe("");
      expect(await readCheckpointRows(db.client)).toHaveLength(1);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "saves the data date, the features table and the installed packages with each checkpoint",
    async () => {
      await insertFeatures(db.client, [
        {
          osmType: "N",
          osmId: 2,
          tags: { place: "village", name: "Oakridge" },
          point: { lat: 46.5, lon: -72.5 },
        },
      ]);
      let calls = 0;
      reply = () =>
        ++calls === 1 ? NO_DATA : { status: 400, body: { error: { code: 400, message: "stop" } } };
      const result = await runCli(cliArgs());
      expect(result.code).toBe(1);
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
    "exits with code 1 before any feature when Nominatim's data date differs from features'",
    async () => {
      reply = () => NO_DATA;
      statusReply = () => ({
        status: 200,
        body: { status: 0, message: "OK", data_updated: "2026-12-05T20:10:00+00:00" },
      });
      const result = await runCli(cliArgs());
      expect(result.signal).toBeNull();
      expect(result.code).toBe(1);
      expect(statusRequests).toHaveLength(1);
      expect(requests).toEqual([]);
      expect(result.stderr).toMatch(/^Error: features and Nominatim hold data of different dates/);
      expect(result.stderr).toContain("2026-12-04T21:19:52Z");
      expect(result.stderr).toContain("2026-12-05T20:10:00Z");
      expect(result.stdout).toBe("");
      expect((await readAllTags(db.client)).N1).toEqual({ place: "village", name: "Lakeview" });
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "retries Nominatim's /status at startup like any other request",
    async () => {
      reply = () => NO_DATA;
      let failures = 1;
      statusReply = () =>
        failures-- > 0
          ? { status: 500, body: { status: 700, message: "Database connection failed" } }
          : STATUS_OK;
      const result = await runCli(cliArgs());
      expect(result.code).toBe(0);
      expect(result.stderr).toMatch(
        /^Nominatim GET .*\/status\?format=json: HTTP 500: .*; retry 1 of 10 in 1 s\n/,
      );
      expect(result.stdout).toContain("  de: 1\n");
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "exits with code 3 when the database cannot be reached, saying a rerun resumes",
    async () => {
      reply = () => NO_DATA;
      const args = cliArgs();
      args[1] = "postgresql://127.0.0.1:1/osm";
      const result = await runCli(args);
      expect(result.signal).toBeNull();
      expect(result.code).toBe(3);
      expect(requests).toEqual([]);
      expect(statusRequests).toEqual([]);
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
      reply = path =>
        path === "/reverse" ? NO_DATA : { status: 404, body: { error: "unexpected request" } };
      const result = await runCli(cliArgs());
      expect(result.stderr).toBe("");
      expect(result.signal).toBeNull();
      expect(result.code).toBe(0);
      expect(result.msFromLastOutputToExit).toBeLessThan(PROMPT_EXIT_MS);
      expect(requests).toHaveLength(1);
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
      reply = path =>
        path === "/reverse" ? NO_DATA : { status: 404, body: { error: "unexpected request" } };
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
      reply = path =>
        path === "/reverse" ? NO_DATA : { status: 404, body: { error: "unexpected request" } };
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
      reply = path =>
        path === "/reverse" ? NO_DATA : { status: 404, body: { error: "unexpected request" } };
      const result = await runCli([...cliArgs(), "--concurrency", "4"], ["--import", WORKER_EXITS]);
      expect(result.signal).toBeNull();
      expect(result.code).toBe(1);
      expect(result.msFromLastOutputToExit).toBeLessThan(PROMPT_EXIT_MS);
      expect(result.stderr).toBe("Error: A transliteration worker failed: it exited with code 3\n");
      expect(result.stdout).toBe("");
      const tags = (await readAllTags(db.client)).N1;
      expect(tags["name:de:x-translit"]).toBeUndefined();
      expect(tags["name:ru:x-translit"]).toBeUndefined();
      expect(await readCheckpointRows(db.client)).toEqual([]);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "survives a dropped idle database connection instead of crashing",
    async () => {
      let terminated = 0;
      reply = async () => {
        const { rows } = await db.client.query<{ terminated: boolean }>(
          `SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> pg_backend_pid()
             AND application_name <> 'osm-transliterator run lock'`,
        );
        terminated += rows.filter(row => row.terminated).length;
        await new Promise(resolve => setTimeout(resolve, 300));
        return NO_DATA;
      };
      const result = await runCli(cliArgs());
      expect(terminated).toBeGreaterThan(0);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("  de: 1\n");
      expect(await readCheckpointRows(db.client)).toEqual([]);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );

  it(
    "reports a transliteration error on stderr, counts it in the summary and still exits with code 0",
    async () => {
      reply = path =>
        path === "/reverse" ? NO_DATA : { status: 404, body: { error: "unexpected request" } };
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
