# 5. CLI

A single command, no subcommands:

| Flag                                    | Purpose                                                                                                                                       | Default                     |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `--db-url <connection-string>`          | PostgreSQL connection string                                                                                                                  | required                    |
| `--nominatim-url <url>`                 | Base URL of the self-hosted Nominatim instance                                                                                                | required                    |
| `--include-poi`                         | Also process POI classes (Section 4)                                                                                                          | off                         |
| `--target-langs <comma-separated list>` | Restrict output to a subset of the 52                                                                                                         | all 52                      |
| `--prefixed`                            | Write `name:<lang>:x-translit` instead of `name:<lang>`                                                                                       | off                         |
| `--batch-size <n>`                      | Entries per bucket, and in the direct-write queue, before flushing (Section 3.3); also the number of features between checkpoints (Section 3) | 500                         |
| `--concurrency <n>`                     | Worker threads for transliteration only; database writes are always one at a time (Section 3.3). `1` = no worker threads                      | `os.availableParallelism()` |
| `--help`                                | Print a short usage of these flags and exit immediately, before any flag validation                                                           | —                           |

**`--target-langs`**: base codes separated by commas, e.g. `fr,de,sr`.

- Normalize before doing anything else with it: trim and lower-case each item, drop repeated codes, sort alphabetically.
- An empty list, an empty item (`fr,,de`, or a comma at either end), or any item that isn't one of the 52 (including a code with a suffix, such as `sr-Cyrl`), is a startup error that names the offending item(s); for an empty item it quotes the whole list. The tool stops before touching the database.
- Only the normalized list is used afterwards, and it is what the checkpoint stores and compares.
- A list that names all 52 counts as not giving the flag at all (both mean "all 52").

**Other validation, errors and exit codes.**

- `--batch-size` and `--concurrency` must be whole numbers of at least 1. Anything else is a startup error that names the flag, before the database is touched.
- Unknown flags and stray positional arguments are errors.
- Error messages go to stderr.
- Exit code 0 after a clean finish and after `--help`. Exit code 1 after any error: invalid flags, a flag mismatch with the saved checkpoint, or any failure that stops the run (Section 3). Skips never change the exit code.

**End-of-run summary** (stdout):

- **Names filled per language.** Each total is the sum of the actual affected-row counts of that language's statements, not the number of entries queued or attempted.
  - This includes `sr` (from `name:sr` / `name:sr-Latn:x-translit`) and copy-backs, each under its own language and added to that language's fills.
  - The `name:sr-Cyrl` backup counts for nothing: it preserves a value, it doesn't fill a language.
  - Every statement writes one key, so each statement's count goes to one language at most (a bucket's `toLanguage`, a direct-write group's `countsFor`).
- **Skips per reason**: failed validation; no usable source (whole-feature skip: such a feature gets no write at all, Section 3.3); empty transliteration result (the call worked but gave nothing to write, Section 3.3); transliteration error (the text's own `transliterate()` call failed, Section 3.3). Transliteration errors are also listed per language pair, only if there are any.
- **Only if there are any**: the administrative entries ignored for lacking an OSM ID or a usable `admin_level`, per `admin_level` (Section 7.1 step 3); and, under the name "country", the features for which no country boundary could be read (Section 7.1 step 5).
- Skips are not logged one by one during the run, except transliteration errors: each is reported on stderr as it happens (Section 3.3, at most 10 lines per language pair). Otherwise only these counts are reported.
- The counters live in memory only, not in the checkpoint. After a resumed run, the summary covers only the work done since the resume, and says so at the top.
