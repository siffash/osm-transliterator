import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  insertFeatures,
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

const runCli = (args: string[], nodeOptions: string[] = []): Promise<CliResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeOptions, CLI, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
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
const requests: string[] = [];

beforeAll(async () => {
  db = await databases.create("main");
  server = createServer(async (request, response) => {
    const url = request.url ?? "";
    requests.push(url);
    let answer: Reply;
    try {
      answer = await reply(new URL(url, "http://localhost").pathname);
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

describe("the built CLI as a child process", () => {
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
    "exits with code 2 when the flags differ from the saved checkpoint, asking Nominatim nothing",
    async () => {
      reply = () => NO_DATA;
      const postgres = createPostgresAdapter({ dbUrl: db.url });
      try {
        await postgres.createCheckpointTable();
        await postgres.saveCheckpoint(
          { osmType: "N", osmId: 1 },
          { includePoi: false, prefixed: true, targetLangs: ["de", "ru"] },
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
    "exits with code 3 when the database cannot be reached, saying a rerun resumes",
    async () => {
      reply = () => NO_DATA;
      const args = cliArgs();
      args[1] = "postgresql://127.0.0.1:1/osm";
      const result = await runCli(args);
      expect(result.signal).toBeNull();
      expect(result.code).toBe(3);
      expect(requests).toEqual([]);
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
      expect((await readAllTags(db.client)).N1["name:de"]).toBe("Lakeview");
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
      expect((await readAllTags(db.client)).N1["name:ru"]).toBe("Лейквью");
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
      expect((await readAllTags(db.client)).N1["name:ru"]).toBe("Лейквью");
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
      expect(tags["name:de"]).toBeUndefined();
      expect(tags["name:ru"]).toBeUndefined();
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
           WHERE datname = current_database() AND pid <> pg_backend_pid()`,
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
      expect(result.stdout).toContain("  transliteration error: 1\n");
      expect(result.stdout).toContain("Transliteration errors per language pair:\n  en->ru: 1\n");
      const tags = (await readAllTags(db.client)).N1;
      expect(tags["name:de"]).toBe("Lakeview");
      expect(tags["name:ru"]).toBeUndefined();
      expect(await readCheckpointRows(db.client)).toEqual([]);
    },
    PROCESS_TIMEOUT_MS + 10_000,
  );
});
