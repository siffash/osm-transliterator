import os from "node:os";
import { parseArgs } from "node:util";
import { SUPPORTED_LANGUAGES } from "./core/language-resolver";

export type CliOptions = {
  dbUrl: string;
  nominatimUrl: string;
  includePoi: boolean;
  targetLangs?: string[];
  prefixed: boolean;
  batchSize: number;
  concurrency: number;
};

export type ParsedArgs = { help: true } | { help: false; options: CliOptions };

export type MainIo = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  setExitCode: (code: number) => void;
};

export const DEFAULT_BATCH_SIZE = 500;

export const USAGE = `Usage: osm-transliterator --db-url <connection-string> --nominatim-url <url> [options]

Fills in missing name:<lang> tags of OpenStreetMap features in a PostgreSQL database.

Flags:
  --db-url <connection-string>   PostgreSQL connection string (required)
  --nominatim-url <url>          Base URL of the self-hosted Nominatim instance (required)
  --include-poi                  Also process POI classes (default: off)
  --target-langs <list>          Comma-separated subset of the 52 languages, e.g. fr,de,sr
                                 (default: all 52)
  --prefixed                     Write name:<lang>:x-translit instead of name:<lang>
                                 (default: off)
  --batch-size <n>               Entries per bucket, and in the direct-write queue, before
                                 flushing; also the number of features between checkpoints
                                 (default: ${DEFAULT_BATCH_SIZE})
  --concurrency <n>              Worker threads for transliteration only; 1 = no worker
                                 threads (default: os.availableParallelism())
  --help                         Print this usage and exit
`;

const SUPPORTED_SET: ReadonlySet<string> = new Set(SUPPORTED_LANGUAGES);

const ALL_LANGUAGES_KEY = [...SUPPORTED_LANGUAGES].sort().join(",");

export const normalizeTargetLangs = (value: string): string[] | undefined => {
  const items = value
    .split(",")
    .map(item => item.trim())
    .filter(item => item !== "");
  if (items.length === 0) {
    throw new Error("--target-langs is empty: give at least one language code, e.g. fr,de");
  }
  const unsupported = [...new Set(items.filter(item => !SUPPORTED_SET.has(item.toLowerCase())))];
  if (unsupported.length > 0) {
    throw new Error(
      `--target-langs contains unsupported language code(s): ${unsupported.join(", ")}. ` +
        `Supported codes: ${ALL_LANGUAGES_KEY}`,
    );
  }
  const normalized = [...new Set(items.map(item => item.toLowerCase()))].sort();
  return normalized.join(",") === ALL_LANGUAGES_KEY ? undefined : normalized;
};

const parsePositiveInteger = (flag: string, value: string | undefined, fallback: number) => {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    throw new Error(`--${flag} must be a whole number of at least 1, got "${value}"`);
  }
  return number;
};

const requireValue = (flag: string, value: string | undefined): string => {
  if (value === undefined || value.trim() === "") {
    throw new Error(`Missing required flag --${flag}`);
  }
  return value;
};

const endOfFlags = (args: readonly string[]) => {
  const index = args.indexOf("--");
  return index === -1 ? args : args.slice(0, index);
};

export const parseFlags = (args: readonly string[]): ParsedArgs => {
  if (endOfFlags(args).includes("--help")) return { help: true };
  const { values, tokens } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: false,
    tokens: true,
    options: {
      "db-url": { type: "string" },
      "nominatim-url": { type: "string" },
      "include-poi": { type: "boolean", default: false },
      "target-langs": { type: "string" },
      prefixed: { type: "boolean", default: false },
      "batch-size": { type: "string" },
      concurrency: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw new Error(`--${token.name} is given more than once`);
    seen.add(token.name);
  }
  const targetLangsFlag = values["target-langs"];
  const options: CliOptions = {
    dbUrl: requireValue("db-url", values["db-url"]),
    nominatimUrl: requireValue("nominatim-url", values["nominatim-url"]),
    includePoi: values["include-poi"],
    prefixed: values.prefixed,
    batchSize: parsePositiveInteger("batch-size", values["batch-size"], DEFAULT_BATCH_SIZE),
    concurrency: parsePositiveInteger("concurrency", values.concurrency, os.availableParallelism()),
  };
  if (targetLangsFlag !== undefined) {
    const targetLangs = normalizeTargetLangs(targetLangsFlag);
    if (targetLangs) options.targetLangs = targetLangs;
  }
  return { help: false, options };
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const processIo: MainIo = {
  stdout: text => process.stdout.write(text),
  stderr: text => process.stderr.write(text),
  setExitCode: code => {
    process.exitCode = code;
  },
};

export const main = async (
  args: readonly string[] = process.argv.slice(2),
  io: MainIo = processIo,
): Promise<void> => {
  try {
    const parsed = parseFlags(args);
    if (parsed.help) {
      io.stdout(USAGE);
      io.setExitCode(0);
      return;
    }
    io.setExitCode(0);
  } catch (error) {
    io.stderr(`Error: ${errorMessage(error)}\nRun with --help to see the usage.\n`);
    io.setExitCode(1);
  }
};
