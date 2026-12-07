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
- `--nominatim-url` must parse as a URL whose scheme is `http` or `https`; anything else is a startup error naming the flag. It is trimmed first, and the run uses the trimmed value, so the value checked is the value used. It is checked after every other flag, so another flag's error comes first. Without this check, a value such as `localhost:8080` would only fail at the first request, after the database has been touched.
- Unknown flags and stray positional arguments are errors.
- Error messages go to stderr.
- Exit codes, so that a wrapper script can tell what to do next. Skips never change the exit code.
  - **0**: a clean finish, or `--help`.
  - **1**: a failure that stops the run (Section 3) and needs a fix before a rerun, because a rerun would most likely stop at the same place: a Nominatim reply with an HTTP status other than 200, 429 or 5xx, a malformed reply, a `fetch` failure that cannot pass on its own (Section 7.1, "Retries"), a failed database write, a failed worker pool, an error from `planFeature`, a failed setup check or changed inputs (Section 3, "Setup checks" and "Checkpointing": another run holding the lock, another session writing to `features`, `features` and Nominatim of different data dates, Nominatim without the `extratags` style, inputs that differ from the saved checkpoint's or changed during the run), or anything else not listed under 3.
  - **2**: the command line is wrong: invalid flags, or a flag mismatch with the saved checkpoint. No names were written.
  - **3**: a service could not be reached: Nominatim still failing after its retries (Section 7.1), or a lost or refused database connection (a system error such as `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN` or `ENOTFOUND`, or `ENOENT` from `connect`, which is how a refused Unix socket fails; SQLSTATE class `08` except `08P01` (a protocol violation, which a rerun would hit again), `57P01`–`57P03`, `53300`, or `55P03` (`features` stayed locked by another session past the lock timeout, Section 3, setup check 4); or `pg`'s own lost-connection and connection-timeout errors, anywhere in the error's cause chain). This includes losing either of the run's own two connections, which hold the run lock and `features` (Section 3, setup checks 1 and 4). The checkpoint is kept, so rerunning the same command later continues from the last saved position; stderr says so after the error. A wrapper that reruns on 3 should cap how often it does: a wrong host or port also gives 3. `ENOTFOUND` counts as unreachable on purpose: a container name stops resolving while its container restarts.

**End-of-run summary** (stdout):

- **Names filled per language.** Each total is the sum of the actual affected-row counts of that language's statements, not the number of entries queued or attempted.
  - This includes `sr` (from `name:sr` / `name:sr-Latn:x-translit`) and copy-backs, each under its own language and added to that language's fills.
  - The `name:sr-Cyrl` backup counts for nothing: it preserves a value, it doesn't fill a language.
  - Every statement writes one key, so each statement's count goes to one language at most (a bucket's `toLanguage`, a direct-write group's `countsFor`).
- **Skips per reason**: failed validation; no usable source (whole-feature skip: such a feature gets no write at all, Section 3.3); empty transliteration result (the call worked but gave nothing to write, Section 3.3); transliteration error (the text's own `transliterate()` call failed, Section 3.3). Transliteration errors are also listed per language pair, only if there are any.
- **Only if there are any**: the administrative entries ignored for lacking an OSM ID or a usable `admin_level`, per `admin_level` (Section 7.1 step 3); and, under the name "country", the features for which no country boundary could be read (Section 7.1 step 5).
- Skips are not logged one by one during the run, except transliteration errors: each is reported on stderr as it happens (Section 3.3, at most 10 lines per language pair). Otherwise only these counts are reported.
- The counters live in memory only, not in the checkpoint. After a resumed run, the summary covers only the work done since the resume, and says so at the top.
