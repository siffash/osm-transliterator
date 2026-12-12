import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { BoundingBox } from "./pbf-header";

export type OsmiumFileInfo = {
  format?: string;
  withHistory: boolean;
  box?: BoundingBox;
  options: Record<string, string>;
};

export type OsmiumProcess = {
  stdin?: Writable;
  stdout: Readable;
  done: Promise<void>;
};

export type OsmiumAdapter = {
  readFileInfo: (path: string, signal?: AbortSignal) => Promise<OsmiumFileInfo>;
  hasLocationsOnWays: (
    path: string,
    info: OsmiumFileInfo,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  startReader: (input: string, signal: AbortSignal, locationsOnWays: boolean) => OsmiumProcess;
  startWriter: (
    headerOptions: Record<string, string>,
    signal: AbortSignal,
    locationsOnWays: boolean,
  ) => OsmiumProcess;
};

export const OSMIUM_COMMAND = "osmium";

export const COPIED_HEADER_OPTIONS = [
  "osmosis_replication_base_url",
  "osmosis_replication_sequence_number",
  "osmosis_replication_timestamp",
] as const;

const STDERR_LIMIT = 4000;

export class OsmiumMissingError extends Error {
  constructor(cause: unknown) {
    super(
      `${OSMIUM_COMMAND} (osmium-tool) is not installed, or not on PATH. The export needs it ` +
        "to read and write .osm.pbf files: install it (Homebrew: brew install osmium-tool; " +
        "Debian and Ubuntu: apt install osmium-tool), then rerun.",
      { cause },
    );
    this.name = "OsmiumMissingError";
  }
}

export class OsmiumFailedError extends Error {
  constructor(what: string, detail: string) {
    super(`osmium ${what} failed: ${detail}`);
    this.name = "OsmiumFailedError";
  }
}

export class OsmiumKilledError extends Error {
  constructor(what: string, signal: string) {
    super(`osmium ${what} was ended by ${signal}`);
    this.name = "OsmiumKilledError";
  }
}

const isMissingCommand = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === "ENOENT" &&
  (error as { syscall?: unknown }).syscall !== "connect";

const trimmed = (text: string): string => {
  const clean = text.trim();
  return clean.length > STDERR_LIMIT ? `…${clean.slice(-STDERR_LIMIT)}` : clean;
};

const run = (args: string[], signal?: AbortSignal): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      OSMIUM_COMMAND,
      args,
      { maxBuffer: 16 * 1024 * 1024, signal },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout);
          return;
        }
        if (isMissingCommand(error)) {
          reject(new OsmiumMissingError(error));
          return;
        }
        reject(new OsmiumFailedError(args[0], trimmed(stderr) || error.message));
      },
    );
  });

const isBox = (value: unknown): value is BoundingBox =>
  Array.isArray(value) &&
  value.length === 4 &&
  value.every(item => typeof item === "number" && Number.isFinite(item));

export const parseFileInfo = (json: string): OsmiumFileInfo => {
  const parsed = JSON.parse(json) as {
    file?: { format?: string };
    header?: Record<string, unknown>;
  };
  const header = parsed.header ?? {};
  const options: Record<string, string> = {};
  if (typeof header.option === "object" && header.option !== null) {
    for (const [name, value] of Object.entries(header.option)) {
      if (typeof value === "string") options[name] = value;
    }
  }
  const boxes = Array.isArray(header.boxes) ? header.boxes : [];
  const info: OsmiumFileInfo = {
    format: parsed.file?.format,
    withHistory: header.with_history === true,
    options,
  };
  if (isBox(boxes[0])) info.box = boxes[0];
  return info;
};

const watch = (what: string, child: ChildProcess): Promise<void> => {
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_LIMIT * 2);
  });
  return new Promise((resolve, reject) => {
    child.on("error", error => {
      reject(isMissingCommand(error) ? new OsmiumMissingError(error) : error);
    });
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else if (signal !== null) reject(new OsmiumKilledError(what, signal));
      else reject(new OsmiumFailedError(what, trimmed(stderr) || `exit code ${code}`));
    });
  });
};

const start = (what: string, args: string[], withStdin: boolean, signal: AbortSignal) => {
  const child = spawn(OSMIUM_COMMAND, args, {
    stdio: [withStdin ? "pipe" : "ignore", "pipe", "pipe"],
    signal,
  });
  const done = watch(what, child);
  done.catch(() => undefined);
  if (child.stdout === null) throw new Error(`osmium ${what} has no output stream`);
  const process: OsmiumProcess = { stdout: child.stdout, done };
  if (child.stdin !== null) process.stdin = child.stdin;
  return process;
};

const scanWayLocations = async (path: string, signal?: AbortSignal): Promise<boolean> => {
  const stop = new AbortController();
  const reader = start(
    "cat (checking for coordinates on ways)",
    ["cat", "--no-progress", "-t", "way", "-f", "opl,locations_on_ways", "--", path],
    false,
    signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
  );
  try {
    const lines = createInterface({ input: reader.stdout });
    for await (const line of lines) {
      if (/ N\S*x[-\d]/.test(line)) return true;
    }
    await reader.done;
    return false;
  } finally {
    stop.abort();
    await reader.done.catch(() => undefined);
  }
};

export const createOsmiumAdapter = (): OsmiumAdapter => ({
  readFileInfo: async (path, signal) =>
    parseFileInfo(await run(["fileinfo", "-j", "--", path], signal)),
  hasLocationsOnWays: async (path, { format, options }, signal) => {
    if (format === "XML" || format === "OPL") return scanWayLocations(path, signal);
    return Object.entries(options).some(
      ([key, value]) => /^pbf_optional_feature_\d+$/.test(key) && value === "LocationsOnWays",
    );
  },
  startReader: (input, signal, locationsOnWays) =>
    start(
      "cat (reading the input file)",
      [
        "cat",
        "--no-progress",
        "-f",
        locationsOnWays ? "opl,locations_on_ways" : "opl",
        "-o",
        "-",
        "--",
        input,
      ],
      false,
      signal,
    ),
  startWriter: (headerOptions, signal, locationsOnWays) =>
    start(
      "cat (writing the output file)",
      [
        "cat",
        "--no-progress",
        "-F",
        "opl",
        "-f",
        locationsOnWays ? "pbf,locations_on_ways" : "pbf",
        "-o",
        "-",
        ...Object.entries(headerOptions).map(([name, value]) => `--output-header=${name}=${value}`),
        "-",
      ],
      true,
      signal,
    ),
});
