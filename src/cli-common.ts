import os from "node:os";
import type { CheckpointPosition } from "./adapter/postgres";

export const describeCheckpointPosition = (position: CheckpointPosition): string =>
  position === null ? "before the first feature" : `at ${position.osmType}${position.osmId}`;

export const STOP_SIGNALS = ["SIGINT", "SIGTERM"] as const;

export type StopSignal = (typeof STOP_SIGNALS)[number];

export type MainIo = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  setExitCode: (code: number) => void;
  onStopSignal?: (listener: (signal: StopSignal) => void) => () => void;
};

export const EXIT_CODES = { ok: 0, failed: 1, usage: 2, unavailable: 3 } as const;

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export const errorMessage = (error: unknown): string => {
  if (error instanceof AggregateError && error.message.trim() === "" && error.errors.length > 0) {
    return error.errors.map(errorMessage).join("; ");
  }
  if (error instanceof Error) {
    if (error.message.trim() !== "") return error.message;
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" && code !== "" ? code : error.name;
  }
  return String(error);
};

export const normalizeDate = (text: string): string | undefined => {
  const trimmed = text.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    return undefined;
  }
  const time = Date.parse(trimmed);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString().replace(".000Z", "Z");
};

export const lockedError = (holderPid: number | undefined): Error =>
  new Error(
    "Another osm-transliterator run, export or country grid load is already working on this database" +
      (holderPid === undefined ? "" : ` (PostgreSQL backend pid ${holderPid})`) +
      ". A run needs the database to itself, and an export cannot start while a run is going: " +
      "wait for it to finish, or stop it, then rerun.",
  );

const UNAVAILABLE_SYSTEM_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EAI_AGAIN",
  "ENOTFOUND",
]);

const UNAVAILABLE_SQLSTATES = new Set(["57P01", "57P02", "57P03", "53300", "55P03"]);

const UNAVAILABLE_PG_MESSAGES = new Set([
  "Connection terminated unexpectedly",
  "Connection terminated due to connection timeout",
  "timeout exceeded when trying to connect",
  "Client has encountered a connection error and is not queryable",
]);

const isUnavailableError = (error: Error): boolean => {
  if (UNAVAILABLE_PG_MESSAGES.has(error.message)) return true;
  const { code, syscall } = error as { code?: unknown; syscall?: unknown };
  if (typeof code !== "string") return false;
  if (code === "ENOENT") return syscall === "connect";
  return (
    UNAVAILABLE_SYSTEM_CODES.has(code) ||
    UNAVAILABLE_SQLSTATES.has(code) ||
    (/^08[0-9A-Z]{3}$/.test(code) && code !== "08P01")
  );
};

const errorsWithin = (error: unknown): Error[] => {
  const found: Error[] = [];
  const pending: unknown[] = [error];
  while (pending.length > 0) {
    const next = pending.pop();
    if (!(next instanceof Error) || found.includes(next)) continue;
    found.push(next);
    pending.push(next.cause);
    if (next instanceof AggregateError) pending.push(...next.errors);
  }
  return found;
};

export const exitCodeFor = (error: unknown): number => {
  const errors = errorsWithin(error);
  if (errors.some(inner => inner instanceof UsageError)) return EXIT_CODES.usage;
  if (errors.some(isUnavailableError)) return EXIT_CODES.unavailable;
  return EXIT_CODES.failed;
};

export const UNAVAILABLE_NOTE =
  "This looks temporary: rerun the same command later; it continues from the last saved position, if there is one.";

export const processIo: MainIo = {
  stdout: text => process.stdout.write(text),
  stderr: text => process.stderr.write(text),
  setExitCode: code => {
    process.exitCode = code;
  },
  onStopSignal: listener => {
    const handlers = new Map<StopSignal, () => void>();
    const remove = () => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    };
    for (const signal of STOP_SIGNALS) {
      const handler = () => {
        remove();
        listener(signal);
      };
      handlers.set(signal, handler);
      process.on(signal, handler);
    }
    return remove;
  },
};

export const exitCodeForSignal = (signal: StopSignal): number => 128 + os.constants.signals[signal];

export const rejectRepeatedFlags = (tokens: readonly { kind: string; name?: string }[]): void => {
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option" || token.name === undefined) continue;
    if (seen.has(token.name)) throw new Error(`--${token.name} is given more than once`);
    seen.add(token.name);
  }
};

export const requireValue = (flag: string, value: string | undefined): string => {
  if (value === undefined || value.trim() === "") {
    throw new Error(`Missing required flag --${flag}`);
  }
  return value;
};

export const endOfFlags = (args: readonly string[]): readonly string[] => {
  const index = args.indexOf("--");
  return index === -1 ? args : args.slice(0, index);
};
