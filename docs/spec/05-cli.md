# 5. CLI

One command, run with the flags below, and two subcommands, each given as the first argument, with flags of its own: `export` (Section 8) and `load-country-grid` (below):

| Flag                                    | Purpose                                                                                                                                                        | Default  |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `--db-url <connection-string>`          | PostgreSQL connection string, best without the password (below)                                                                                                | required |
| `--include-poi`                         | Also process POI classes (Section 4)                                                                                                                           | off      |
| `--target-langs <comma-separated list>` | Restrict output to a subset of the 52                                                                                                                          | all 52   |
| `--batch-size <n>`                      | Features per batch: a batch's names are transliterated and written together, in one statement, and the position is saved after each batch (Sections 3 and 3.3) | 500      |
| `--concurrency <n>`                     | Worker threads for transliteration only; database writes are always one at a time (Section 3.3). `1` = no worker threads                                       | 4        |
| `--help`                                | Print a short usage of these flags, a line for each subcommand, and exit immediately, before any flag validation                                               | —        |
| `--version`                             | Print the version of this package and of the packages a resume compares (below), and exit immediately, before any flag validation; `--help` wins over it       | —        |

**`--db-url`**: a PostgreSQL connection string, read by `pg-connection-string` as `pg` reads it, for the run and both subcommands.

- Its password, when it has one, is used first; otherwise `PGPASSWORD`, which `pg` reads itself; otherwise, only when the server asks for one, the password file (`~/.pgpass`, or `PGPASSFILE`), read with `pgpass`. Unlike libpq, `pgpass` skips the file while `PGPASSWORD` is set, even to an empty string, and for a Unix socket it matches the host field against the socket directory only, where libpq also takes `localhost` for its default socket directory. The adapter reads the file itself, through `pg`'s `password` function, because `pg`'s own reading of it prints a deprecation warning on stderr.
- When the server asks for a password and none of them has one, the error says to set `PGPASSWORD` or add a line to `~/.pgpass` (exit 1), instead of `pg`'s `client password must be a string`.
- A NUL character (`%00`) anywhere in the connection string stops the run before it connects (exit 1). `pg-protocol` ends each startup parameter at the first NUL and has no fix, so a NUL in, say, the database name would let the rest of it set another parameter, such as `search_path`.
- `--help` and the README say to leave the password out of `--db-url`: a password there shows in the process list for every user of the machine.

**`--target-langs`**: base codes separated by commas, e.g. `fr,de,sr`.

- Normalize before doing anything else with it: trim and lower-case each item, drop repeated codes, sort alphabetically.
- An empty list, an empty item (`fr,,de`, or a comma at either end), or any item that isn't one of the 52 (including a code with a suffix, such as `sr-Cyrl`), is a startup error that names the offending item(s); for an empty item it quotes the whole list. The tool stops before touching the database.
- Only the normalized list is used afterwards, and it is what the checkpoint stores and compares.
- A list that names all 52 counts as not giving the flag at all (both mean "all 52").

**`--concurrency`**: the default is a fixed 4, not the number of cores.

- Each worker thread loads its own copy of the transliteration dictionaries, so every worker adds memory, even one that adds no speed.
- Transliteration sets the pace: finding the boundaries costs about 45 milliseconds per 1,000 features, half a minute for all of Quebec. More workers help while a core is free for each. Measured on Quebec on an 8-core machine that also ran PostgreSQL (the first 3 minutes of a run, in features/second and peak memory): `1`: 265, 0.6 GB; `2`: 471, 0.9 GB; `3`: 564, 1.1 GB; `4`: 704, 1.3 GB; `8`: 805, 2.0 GB. A whole run at `2` took 20 minutes (560 features/second on average).
- The default is 4: about 1.5 times as fast as 2 for 0.4 GB more, and still within the cores and memory of an ordinary laptop. It does not follow the number of cores, because every worker costs memory, and the database and other programs need cores too. The progress lines say when transliteration holds the run up, and suggest one more worker while a core is left ("Progress" below).

**`--version`**: a resume refuses changed installed packages (Section 3, "Checkpointing"), so the operator can see what a run will record before starting it, and compare it with what an unfinished run recorded.

- stdout: `osm-transliterator <version>` on the first line, for scripts. Then, unless there are none, `Packages that can change the names written: a run records them, and its resume` / `refuses to go on if any of them changed:` and one line per other package of `adapter/installed-packages` (Section 7), indented by two spaces, as `<name> <version>` (a package installed in two versions gets both, as `1.0.0 and 1.1.0`), sorted by name.
- Only the main command has it: after `export` or `load-country-grid` it is an unknown flag (exit 2). After `--` it is a stray argument, as `--help` is.
- Failing to read the installed packages is exit 1.

**Other validation, errors and exit codes.**

- `--batch-size` and `--concurrency` must be whole numbers of at least 1. Anything else is a startup error that names the flag, before the database is touched.
- Unknown flags and stray positional arguments are errors. `export` and `load-country-grid` count as subcommands only as the first argument; anywhere else they are stray arguments.
- Error messages go to stderr.
- Exit codes, so that a wrapper script can tell what to do next. Skips never change the exit code.
  - **0**: a clean finish, `--help` or `--version`.
  - **1**: a failure that stops the run (Section 3) and needs a fix before a rerun, because a rerun would most likely stop at the same place: a failed database write, a failed boundary query, a failed worker pool, an error from `planFeature`, a failed setup check or changed inputs (Section 3, "Setup checks" and "Checkpointing": another run holding the lock, another session writing to `features`, no usable osm2pgsql import, inputs that differ from the saved checkpoint's or changed during the run), or anything else not listed under 3.
  - **2**: the command line is wrong: invalid flags, or a flag mismatch with the saved checkpoint. No names were written.
  - **3**: the database could not be reached: a lost or refused database connection (a system error such as `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN` or `ENOTFOUND`, or `ENOENT` from `connect`, which is how a refused Unix socket fails; SQLSTATE class `08` except `08P01` (a protocol violation, which a rerun would hit again), `57P01`–`57P03`, `53300`, or `55P03` (`features` stayed locked by another session past the lock timeout, Section 3, setup checks 3 and 4); or `pg`'s own lost-connection and connection-timeout errors, anywhere in the error's cause chain). This includes losing any of the run's own three connections, which hold the run lock, `features` and the boundary index (Section 3, setup checks 1, 3 and 4). The checkpoint is kept, so rerunning the same command later continues from the last saved position; stderr says so after the error. A wrapper that reruns on 3 should cap how often it does: a wrong host or port also gives 3. `ENOTFOUND` counts as unreachable on purpose: a container name stops resolving while its container restarts.
  - **130** or **143**: stopped by SIGINT (Ctrl+C) or SIGTERM, after saving the position (Section 3, "Stopping on a signal"). The summary is printed; rerunning the same command resumes. A second signal ends the process at once, killed by that signal (a shell shows 130 or 143 for it too), without a summary.

**End-of-run summary** (stdout):

- **Features processed**: the in-scope features finished, those of the runs before a resume included.
- **Names filled per language.** Each total is the number of rows that really got that language's key, as the write statements report them (Section 3.3), not the number of entries queued or attempted.
  - This includes `sr` (from `name:sr-Latn:x-translit`) and copy-backs, each under its own language and added to that language's fills.
  - Each key belongs to one language (a bucket's `toLanguage`, a direct write's `countsFor`), so each key's count goes to one language.
- **Skips per reason**: failed validation; no usable source (whole-feature skip: such a feature gets no write at all, Section 3.3); empty transliteration result (the call worked but gave nothing to write, Section 3.3); transliteration error (the text's own `transliterate()` call failed, Section 3.3). Transliteration errors are also listed per language pair, only if there are any.
- **Only if there are any**: the features whose chain got no country item (counted under `country`, Section 7.1, step 4 of the location).
- The summary is for the operator, so its labels are plain words, not the spec's terms: `Skipped:` lists `names whose source text failed the check for its language`, `features with no usable source name`, `names whose transliteration came back empty` and `names whose transliteration failed`, then `Failed transliterations per language pair:`; the country line reads `Features without a country boundary: …`.
- Skips are not logged one by one during the run, except transliteration errors: each is reported on stderr as it happens (Section 3.3, at most 10 lines per language pair). Otherwise only these counts are reported.
- The counters are saved with each checkpoint and a resume starts from them (Section 3, "Checkpointing"), so the summary of a resumed run covers the whole run. A resumed run says so in a first line: `Resumed run: the counts below include the work saved before the resume.`
- A run stopped by a signal prints the summary too, with this line above everything else: `Stopped before the end: the counts below cover the work up to the saved position. Rerun the same command to resume.`

**Progress** (stderr). Every 30 seconds from the start of the run, `run` prints one line through `progress` (Section 7, `cli`). During setup it names the current step, for example `Progress: waiting for the SHARE lock on features`. Once feature processing begins, it reports counts even while waiting for a boundary lookup or a write.

```
Progress: 1,500,000 of 12,000,000 features (12.5%), 250 features/second, about 11 h 40 min left
```

- The first number counts features planned, including those saved before a resume. The second is the number of in-scope features in the whole table (with the run's `--include-poi`). While features remain, the percentage is rounded down. Once the planned count reaches or exceeds the total, the line drops the percentage and time estimate. While the final batch finishes transliteration, writes and checkpoint work, the line reads `Progress: 1,500,000 features planned, finishing the final batch`.
- The number in scope comes from one `count(*)` with the read query's conditions (Section 7, `adapter/postgres`, `countFeatures`), started once setup is done (the checkpoint check, the boundary index and, for a fresh run, the initial checkpoint) and run in the background, so that the first feature doesn't wait for it (about 12 seconds on Quebec). The run cancels it when it ends first. Until it is done, the line reads `Progress: 600 features done (still counting the features in scope), 20 features/second`. If it fails, one line says so, `Progress: could not count the features in scope, so the progress lines give no total: <error>`, and the next lines leave out the total, the share and the time left.
- The rate counts only this run's features over the time since its feature loop started; the time left divides the features not yet done by it (`less than a minute left`, `about 40 min left`, `about 2 h 5 min left`). Below 10 features per second the rate has one decimal; below 0.1, it reads `under 0.1 features/second`. Before this run's first feature, there is no rate and no time left.
- **Held up by transliteration.** When transliteration held the run up for at least 10% of the time since the previous line (or since the start of the feature loop, for the first line), the line ends with how much, rounded to a whole percent, and one more worker to try: `Progress: 37,525 of 680,891 features (5.5%), 313 features/second, about 34 min left (transliteration held it up 39% of the time: try --concurrency 3)`. Below 10%, the line has no hint: the database sets the pace.
  - At `--concurrency` 1, the time counted is every moment a `transliterate()` call is running, overlapping calls once: it runs on the main thread, so nothing else moves meanwhile.
  - Above 1, it is the time the loop waits for the batch before to finish (Section 3, "Checkpointing") while that batch is still being transliterated. The wait for its write and save is not counted.
  - It suggests no more workers than the machine has cores (`os.availableParallelism()`): when `--concurrency` is already that many or more, the line ends `(transliteration held it up 65% of the time; this machine has no core free for another worker)` instead. Other programs on the machine may still use the cores, so another worker helps only if a core is really free.
  - In the setup measured under `--concurrency` above, over the first 3 minutes of a run, the lines said 90–96% at `1`, 46–84% at `2`, 40–82% at `3`, 42–80% at `4` and 34–65% at `8`: at every value, transliteration sets the pace. At `8` on that 8-core machine it suggests no more workers.

**`load-country-grid`** loads the country grid (Section 6) into `country_osm_grid`, so that setup needs no Python. Its flags, parsed with the same rules as `export`'s: `--db-url` (required), `--wheel <file>` (optional), `--help`.

- On its own connection (`osm-transliterator load-country-grid`) it first takes the run lock in shared mode (`pg_try_advisory_lock_shared`, Section 3, setup check 1), and releases it once loaded or failed: while a run holds the lock it stops at once, and no run can start while it loads. It then checks that the database has PostGIS, no `country_osm_grid` (neither in `public` nor anywhere on the `search_path`, where runs look for it) and no checkpoint row (an unfinished run recorded that there was no grid, and would refuse to resume once one is loaded, Section 3, "Frozen inputs"). Each of these failures stops it before anything is downloaded (exit 1). It never drops or replaces the table.
- It then reads the `nominatim-db` 5.3.3 wheel, from `--wheel` or by downloading its pinned PyPI URL with `fetch`, and refuses it unless its SHA-256 is the pinned one (exit 1). From the wheel (a zip file) it reads `nominatim_db/resources/country_osm_grid.sql.gz`, gunzips it, takes the data date from its header and the rows from its `COPY … FROM stdin` block, all in memory.
- In one transaction (`lock_timeout` 10 seconds) it takes a transaction-level advisory lock of its own (`pg_advisory_xact_lock`, key `osmtgrid`), so that two loads at once wait for each other and the second finds the table instead of failing on PostgreSQL's catalog, then checks again, creates the table as Nominatim's file does (`country_code varchar(2)`, `area double precision`, `geometry geometry`), inserts the rows 500 at a time, creates `idx_country_osm_grid_geometry` (GiST), runs `ANALYZE` and commits. Any error or a stop signal rolls it back, so nothing is left behind.
- stdout: `Loaded country_osm_grid: <n> rows from nominatim-db 5.3.3, data as of <date>.` Exit codes: 0, 1 as above, 2 for invalid flags, 3 when the database or PyPI cannot be reached (a system error from the download is kept in the cause chain) or PyPI answers 5xx or 429, 130 or 143 on SIGINT or SIGTERM.
