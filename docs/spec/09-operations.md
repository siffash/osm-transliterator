# 9. Operations reference

The full operator reference for the CLI. The [README](../../README.md) gives the short path (Install, Setup, Run, Export); this section has the details behind each step. The rules themselves are in Sections 3, 5 and 8.

## Install

`npm install -g osm-transliterator` puts the `osm-transliterator` command on your `PATH`. The package also contains the osm2pgsql import config that [Setup](../../README.md#setup) uses:

```sh
ls "$(npm root -g)/osm-transliterator/import/features.lua"
```

After a folder install, use `npx osm-transliterator` from that folder in place of `osm-transliterator`; in a source checkout, `node dist/cli.mjs`.

### Into a folder of its own

If `npm install -g` fails with `EACCES` (writing to npm's global folders needs root), don't use `sudo`; install into a folder instead:

```sh
mkdir ~/osm-transliterator-run
cd ~/osm-transliterator-run
npm init -y
npm install osm-transliterator
npx osm-transliterator --help
```

Run it from that folder with `npx osm-transliterator`; from any other folder, npx would download a separate copy. The import config is `node_modules/osm-transliterator/import/features.lua` in that folder.

### Trying it with npx

```sh
npx --yes osm-transliterator --help
```

npx downloads the latest version into its own cache and runs it. Use this only to try the tool; for a real run, use one of the installs above:

- Setup needs `import/features.lua`, which npx doesn't leave at a fixed path.
- An installed copy doesn't change until you update it, while npx (npm 11) checks for a newer version every time it starts. A run resumed through npx could use a different version from the one that started it, which the tool then refuses (exit 1).

`--yes` skips the question npx asks in a terminal before downloading.

### From source

```sh
git clone https://github.com/siffash/osm-transliterator.git
cd osm-transliterator
npm ci
npm run build
node dist/cli.mjs --help
```

Use `node dist/cli.mjs` in place of `osm-transliterator`; the import config is `import/features.lua` in the checkout. Installing straight from the Git URL (`npm install github:siffash/osm-transliterator`) does **not** work: `dist/` is not committed and that install does not build it, so there is no command afterwards.

### Path pitfalls

- npm 11 replaces any UUID in its output with `***`. So when npm's global folder has a UUID in its path (for example a per-session temporary folder set as npm's `prefix`), `$(npm root -g)` gives a broken path. Check it with `ls` before passing it to osm2pgsql.
- Homebrew's `postgresql@N` is keg-only: put `$(brew --prefix)/opt/postgresql@N/bin` on `PATH` (`/opt/homebrew/...` on Apple Silicon, `/usr/local/...` on Intel) before using `psql`, `createdb` or `pg_ctl`.

## Setup details

### The import (Setup step 2)

- `-S` is the import config from the global install. After a folder install, give `node_modules/osm-transliterator/import/features.lua` in that folder; in a source checkout, `import/features.lua`.
- `--slim` keeps working data in the database instead of RAM. Add `--cache <MB>` to size the node cache (a bit more than the `.pbf` size, or about 75% of RAM if that is smaller).
- `--drop` removes the working tables at the end. The tool never applies change files.
- Result: the table `features (osm_type char(1), osm_id bigint, tags jsonb, geom geometry(Geometry, 4326))` with a B-tree index on `(osm_type, osm_id)` and a GiST index on `geom`. It holds the nodes, the ways and the `multipolygon`, `boundary` and `waterway` relations that have a `name` or `name:*` key or are administrative boundaries (named or not); the tool itself picks the features in scope (see [What it writes](#what-it-writes)). On Quebec that is 789,523 rows (12.5 million without this filter): a 0.7 GB database, imported in about 2 minutes on an 8-core laptop. Rows whose geometry could not be built are kept, with `geom` NULL.
- osm2pgsql also writes its own small `osm2pgsql_properties` table. The tool records its `current_timestamp` (the time of the newest object in the file) with its saved position, to notice an update of `features` before a resume, so keep the table.
- Do not use your own import config: the tool depends on this exact table shape, on the 4326 projection, and on no row being dropped for bad geometry.

### The country grid (Setup step 3)

The tool finds the administrative boundaries around each feature in `features` itself, and the feature's country from the country boundary that contains it. A regional extract (a province, a state, part of a country) holds the country's relation but not its whole shape, so there no feature would get a country: no country language when no boundary has a `default_language`, and no `default_language` of the country itself. Nominatim's country grid fills the gap: a simplified shape of every country, made from OpenStreetMap data by the Nominatim project (licence ODbL, data of 2024-06-10). It holds 11,811 rows and loads in a few seconds.

- The grid ships inside Nominatim's Python package `nominatim-db` 5.3.3. The command downloads that package from PyPI (a 15 MB file, nearly all of it this grid), checks it against its known SHA-256, and reads the grid out of it in memory. Nothing is installed or kept on disk, and no Python is needed.
- Without network access, download the file elsewhere (its URL is in `osm-transliterator load-country-grid --help`) and give it with `--wheel <file>`.
- Its data date is the newest one available: 5.3.3 is the latest `nominatim-db` release, and the grid on nominatim.org (`/data/country_grid.sql.gz`, published 2024-08-02) is the same file, byte for byte. Country borders seldom move, and the grid matters only where no complete country boundary of `features` covers a feature.
- The command creates the table `country_osm_grid`, fills it and builds its index in one transaction, so a failure or Ctrl+C leaves nothing behind. It refuses a database that already has the table (exit 1). To load it again, `DROP TABLE country_osm_grid;` first.
- It also refuses while a run goes or is unfinished (exit 1): the run recorded that there was no grid, and would refuse to resume with one.
- Without the table a run still works: it says so on stderr when it starts, and the summary counts the features left without a country. On an extract that holds whole countries (a country, a continent, the planet), the grid only matters near the edges.
- The run copies the table when it starts, and records its identity with the saved position: don't drop or reload it while a run (or one of its resumes) is unfinished.

## Database password

A password in `--db-url` is used first, then `PGPASSWORD`, then the password file. While `PGPASSWORD` is set, even to nothing, the file is not read. When the database asks for a password and none of them has one, the run stops with exit 1: `The database asks for a password, and none was given: …`. The same holds for `export`.

- **`~/.pgpass`**: one line per connection, `host:port:database:user:password`, where `*` matches anything (for a Unix socket, the host is the socket directory). The file must be readable only by you (`chmod 600 ~/.pgpass`); otherwise it is ignored, with a warning. `PGPASSFILE` names another file; on Windows it is `%APPDATA%\postgresql\pgpass.conf`.
- **`PGPASSWORD`**: other users can't see it in `ps`, but PostgreSQL advises against it, since some systems show a process's environment to other users. Set it without a trace in your history, for example with `read -rs PGPASSWORD && export PGPASSWORD` in bash or zsh.

A `--db-url` with a NUL character (`%00`) anywhere in it is refused before connecting, with exit 1, for `export` too: `pg` would cut the value there and read the rest as another connection setting.

## Flags

- `--target-langs` is trimmed, lower-cased, de-duplicated and sorted (`" FR,de ,fr"` is accepted as `de,fr`). An empty list, an empty item (`fr,,de`), an unknown code, or a code with a suffix (`sr-Cyrl`) is an error.
- `--batch-size` and `--concurrency` must be whole numbers of at least 1.
- `--concurrency` defaults to 4, not to the number of cores. Each worker holds its own copy of the transliteration dictionaries, about 0.2 GB. Transliteration sets the pace, so more workers help as long as a core is free for each: on a machine with fewer than 5 cores, or little free memory, give a lower number. On Quebec, on an 8-core laptop, over the first 3 minutes: `1`: 265 features/second, 0.6 GB; `2`: 471, 0.9 GB; `3`: 564, 1.1 GB; `4`: 704, 1.3 GB; `8`: 805, 2.0 GB.
- Unknown flags and positional arguments are errors.
- All flag errors happen before the database is touched.
- Database writes are always one at a time, whatever `--concurrency` is.

Only a few languages, without worker threads:

```sh
osm-transliterator --db-url postgresql://localhost/osm --target-langs en,de,ru,ka,sr --concurrency 1
```

- zsh (the macOS default shell) does not split an unquoted variable into words, so `osm-transliterator $FLAGS` passes all flags as one argument and fails with `Unknown option`. Write the flags out, or use a zsh array.

## Output

- **stdout**: only the summary, at the end or after a stop by Ctrl+C or SIGTERM (or the usage, for `--help`, or the versions, for `--version`).
- **stderr**: at the start, a warning when the database has no `country_osm_grid` ([Setup step 3](../../README.md#3-load-the-country-grid)) and one naming the boundaries left out because their shape in `features` is invalid; a progress line every 30 seconds (see [Progress](#progress)); errors; transliteration errors as they happen: the first 10 per language pair, then one line saying that further failures of that pair are only counted; and, on Ctrl+C or SIGTERM, a line saying that the run is stopping.

| Exit code | Meaning                                                                                                                                                                            | What to do                                           |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 0         | Clean finish, `--help` or `--version`                                                                                                                                              | Nothing                                              |
| 1         | A failure that a plain rerun would most likely hit again (see [Stopping, resuming, restarting](#stopping-resuming-restarting) and [Checks the tool makes](#checks-the-tool-makes)) | Fix the cause, then rerun the same command to resume |
| 2         | Invalid flags, or flags that differ from the saved position. No names were written                                                                                                 | Correct the command                                  |
| 3         | The database refused or lost the connection, or `features` stayed locked by another session for 5 minutes                                                                          | Rerun the same command later; it resumes             |
| 130, 143  | Stopped by Ctrl+C (SIGINT) or SIGTERM: the position is saved and the summary printed. A second Ctrl+C stops at once, without a summary, keeping the position saved last            | Rerun the same command to resume                     |

After exit 3, stderr has a second line: `This looks temporary: rerun the same command later; it continues from the last saved position, if there is one.` A wrong host or port in `--db-url` also gives exit 3, so a script that reruns on 3 should give up after a few tries:

```sh
for attempt in 1 2 3 4 5 6; do
  osm-transliterator --db-url postgresql://localhost/osm
  code=$?
  [ "$code" -eq 3 ] || break
  [ "$attempt" -lt 6 ] && sleep 300
done
echo "exit: $code"
```

### Summary

As printed on a small test database:

```
Features processed: 2
Names filled per language:
  de: 2
  en: 1
  ka: 2
  ru: 2
  sr: 2
Skipped:
  names whose source text failed the check for its language: 0
  features with no usable source name: 0
  names whose transliteration came back empty: 0
  names whose transliteration failed: 0
Features without a country boundary: 2
```

- Each total counts rows actually changed, not values attempted.
- A name is skipped when its source text doesn't pass the library's check for its own language (`validateLanguage`), when the transliteration gives back nothing, or when it fails. A feature with no usable source name gets no names at all. A later run fills in what was skipped once the cause is gone.
- `Failed transliterations per language pair:` follows the skips only when there are any.
- `Features without a country boundary` appears only when it has something to count: no country boundary in `features` contains the feature, and none has the code that `country_osm_grid` gives for its place (or the grid gives none, or there is no grid). It is large without the grid on a regional extract, and on a hand-made test database without country relations.
- `Features processed` counts the in-scope features done.
- The counts are saved with the position, so after a resume they cover the whole run, and the first line is `Resumed run: the counts below include the work saved before the resume.` One exception: names written after the last saved position by a run that stopped without saving it (a crash, a kill, a failure, a second Ctrl+C) are usually left out.
- After a stop by Ctrl+C or SIGTERM, the first line is `Stopped before the end: the counts below cover the work up to the saved position. Rerun the same command to resume.`

### Progress

Every 30 seconds, the run prints a line on stderr. During setup it names the current step, for example `Progress: waiting for the SHARE lock on features`. Once feature processing begins, the line shows counts even while the run waits for a lookup or a write.

```
Progress: 1,500,000 of 12,000,000 features (12.5%), 250 features/second, about 11 h 40 min left
```

- The first number counts features planned, including those saved before a resume. The rate is this run's average, and it estimates the time left while features remain. During the final write, the line reads `Progress: 1,500,000 features planned, finishing the final batch`.
- The features in scope are counted in the background when the run starts (about 12 seconds on Quebec). Until then the line reads `Progress: 600 features done (still counting the features in scope), 20 features/second`. If the count fails, a line says so, and the next lines give no total and no time left.
- When transliteration held the run up for at least 10% of the time since the line before, the line ends with a hint: `(transliteration held it up 39% of the time: try --concurrency 3)`. The hint never suggests more workers than the machine has cores (it then says that no core is free), but other programs may use them too, so check the features/second after the change. No hint means the database sets the pace, and more workers would only cost memory.

After setup, the tool records the start of the run in a one-row table. Its initial position is `B`, ID `0`, meaning “before the first feature.” Each saved batch replaces that position with its last feature. If the first batch is interrupted before its position is saved, export refuses to write a file. Rerunning the same command scans from the beginning.

```sh
psql -d osm -c 'SELECT osm_type, osm_id, flags, updated_at FROM osm_transliterator_checkpoint;'
```

Features are processed in a fixed order: nodes (`N`), then relations (`R`), then ways (`W`), by `osm_id` within each type. `updated_at` changing means the run is moving. Before the first feature, the run copies the administrative boundaries of `features` into an index of its own (see [Checks the tool makes](#checks-the-tool-makes)). It then finds the boundaries around 1,000 features at a time in one query, the next 1,000 while it works on the current ones, and each batch is transliterated and written while the next one is being planned. For scale: Quebec (680,891 features in scope) took about 20 minutes with `--concurrency 2`, at about 560 features/second and 0.9 GB of memory, on an 8-core laptop.

## Stopping, resuming, restarting

- **Stop**: Ctrl+C or kill, at any moment. No data is lost: the position is saved only after every write it covers has finished.
  - The first Ctrl+C (SIGINT), or a plain `kill` (SIGTERM), stops the run cleanly: the feature in progress is finished, the position is saved, the summary is printed, and the exit code is 130 (143 for SIGTERM). Waiting for a write or a check to finish can take a moment.
  - A second Ctrl+C stops at once, keeping the position saved last, without a summary. So do `kill -9` and a crash.
- **Resume**: run the same command again with the same `--include-poi` and `--target-langs`, on the same inputs (see [Checks the tool makes](#checks-the-tool-makes)). `--batch-size` and `--concurrency` may differ.
- **Different flags while a position is saved**: refused with exit 2 and a message naming both flag sets. Either rerun with the saved flags, or delete the position to start over:

```sh
psql -d osm -c 'DELETE FROM osm_transliterator_checkpoint;'
```

- **Different inputs while a position is saved**: refused with exit 1 and a message naming what changed.
- **Clean finish**: the saved row is deleted (the table stays, empty).
- **A failure stops the run**: a failed database write, a lost database connection (not retried), a failed boundary query, a crashed worker. Nothing is skipped. An error while planning one feature starts with that feature's type and ID (e.g. `N13308608377: …`); a failed copy of the boundaries starts with `Building the boundary index:`; a failed boundary query starts with `Finding the boundaries of N1 to N1000:`, naming the first and last feature it was for; a failed write starts with `Writing names to <n> features:`. Fix the cause if there is one, then rerun the same command to resume. The exit code says which kind of failure it was.
- **A transliteration library error never stops the run**: that one name in that one language is skipped, counted, and reported on stderr.

### Checks the tool makes

Names already written are never replaced, so a run made with the wrong inputs could only be undone by a fresh import. The tool therefore checks its inputs, and stops with exit 1 before it writes anything when one is wrong (Section 3, "Setup checks" and "Checkpointing", has the exact rules):

- **One run per database.** Each run holds a PostgreSQL advisory lock on its database until it ends. A second run on the same database stops at once, naming the PostgreSQL backend pid of the run that holds the lock. An export and `load-country-grid` hold the same lock in shared mode, so a run can't start while one of them goes either, and neither can start while a run goes. If the connection holding the lock is lost, the run stops at its next write or checkpoint, with exit 3; if its second connection (below) is lost, at its next write.
- **An osm2pgsql import.** `features` must exist, and so must `osm2pgsql_properties` with its `current_timestamp` row (osm2pgsql 1.9 and later write it). A database without them (an older osm2pgsql, or a table made by hand) is refused.
- **No other writer to `features`.** Once the check above has passed, the run holds `features` in `SHARE` mode until it ends, on two connections of its own (both shown as application `osm-transliterator run lock` in `pg_stat_activity`). Reading `features` stays possible, but any other session's `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `COPY` or `DROP` on it has to wait. The run's own writes go through whichever connection holds `features`, each committed at once. Before that commit, the other connection already asks for `features`, so it takes the lock over ahead of any session that asked later: `features` is never free while the run goes on. Before every commit the run also looks for a session waiting to write; if there is one, it undoes its own unfinished write and stops with exit 1, naming that session's pid, user, application and query. The run also refuses to start while another session has an unfinished write to `features`. It reads `features` through the connection that holds it, so a session waiting to `DROP` or `TRUNCATE` it cannot make the run hang.
- **One picture of the boundaries.** Once it holds `features`, the run opens a third connection (application `osm-transliterator locator`), which copies the administrative boundaries of `features` and the `country_osm_grid` table into temporary tables with an index (about 10 seconds on Quebec). Every feature's boundaries come from that copy, so the run sees the same boundaries from start to end. This copy does not go through the connection that holds `features`: when a session is waiting to `DROP` or `TRUNCATE` `features` at that moment, it waits behind that session, and after 5 minutes the run stops with exit 3, naming it. A boundary whose shape in `features` is invalid is left out, with a warning on stderr naming it (the first 20, then how many more).
- **Nothing changes during the run.** The data date is checked again before every checkpoint is saved, and before the checkpoint is deleted at the end, together with the identity of the `features` and `country_osm_grid` tables, which a re-import, a restore or a reload changes. When one of them changed, the run stops and the checkpoint stays at its last position.
- **Nothing changes between resumes.** The checkpoint row also stores, in its `inputs` column, the data date, the identity of the `features` and `country_osm_grid` tables (or that there is no grid), and the name and version of every installed package that can change the names written (this package and its transliteration libraries, recursively; not `pg`, `pg-connection-string` or `pgpass`, which only connect to the database). A resume is refused when any of them differs, with a message naming each change. `osm-transliterator --version` lists the packages and versions a run would record now. A row whose inputs or counts cannot be read is refused too, with a message that says to delete it and run again on a fresh import.

Either put back what changed and rerun the same command to resume, or start over: delete the checkpoint row (`DELETE FROM osm_transliterator_checkpoint;`) and run again on a fresh import of `features`.

Side effects of these locks:

- On its three own connections the run turns off `idle_session_timeout`, `idle_in_transaction_session_timeout` and `transaction_timeout` (those the server has), so that a server-wide setting cannot end the run's locks, or its copy of the boundaries, while it waits.
- Every connection of the run waits at most 5 minutes for any lock; then the run stops with exit 3, so it never hangs on a lock.
- Autovacuum skips `features` while a run is going (it does not wait for locks), and catches up after the run. A manual `VACUUM` or `ANALYZE` of `features`, and an anti-wraparound autovacuum, wait for the run instead, and can make the run wait for them in turn: after 5 minutes of waiting for `features`, the run stops with exit 3, naming the sessions in its way.
- Between a stopped run and its resume nothing is held: other sessions can write to `features` then, and the resume reads it as it finds it (the checks above still catch a re-import).

To regenerate names after changing inputs (a new extract, a new library version, a country grid loaded later), start from a fresh import: names already written, the tool's own included, are never replaced.

## What it writes

- **Scope.** Features with a `name` or any `name:*` key, and at least one of: `place`, `boundary=administrative`, `natural`, `highway`, `waterway` (or a `type=waterway` relation), `historic`, `leisure`, `man_made`, `aeroway`, `railway`. With `--include-poi`, also `amenity`, `shop`, `tourism`, `office`, `craft`, `healthcare`. No other feature is changed.
- **Source language.** Taken, in order, from: the nearest boundary's `default_language` (or the country's single official language when no boundary has one); a single `name:<lang>` tag equal to `name`; the letters of `name`; a fixed order of the feature's own language tags (the list under [Supported languages](../../README.md#supported-languages) in the README); and last, a guess from the letters of a tag whose script does not fit its language. A feature where none of these finds anything gets no write at all (`features with no usable source name` in the summary).
- **Keys.** Every name is written as `name:<lang>:x-translit` (Serbian: `name:sr-Latn:x-translit`), only where that key is missing. A language counts as present, and gets nothing, when it has a valid `name:<lang>` tag (or a variant such as `name:de-AT`) or its `:x-translit` key. A value that fails its language's script check, such as a pinyin `name:zh`, makes the language missing: the generated name then goes next to it, and the mapper's value stays.
- **Copy-back.** The source language itself gets the source text as `name:<source>:x-translit`, when it has no valid name of its own (for example when the source was the bare `name`). Not for `sr`, which has its own rule.
- **Other languages.** A missing language with a non-Latin script is transliterated from an existing tag in the same script when the feature has one (e.g. `name:uk` from `name:ru`), otherwise from the source. Latin-script languages always come from the source: most keep a Latin name unchanged, while `az`, `lt`, `lv`, `sq` and `sr` re-spell it by its pronunciation in the source language.
- **Serbian.** The output is Latin script, under `name:sr-Latn:x-translit`. A Cyrillic `name:sr*` tag (or a Cyrillic `name`, where the region's languages include Serbian) is converted to Latin; the Cyrillic tag stays as it is. Where a Latin `name:sr*` tag already exists, nothing is done. Otherwise the Serbian name is filled like the other Latin-script languages.
- **Never written**: `not:name*`, `old_name*`, any column of `features` other than `tags`, any table other than `features` and `osm_transliterator_checkpoint` (`country_osm_grid` is only read). The run's copy of the boundaries is in temporary tables of its own connection, which go away with it. The export writes nothing to the database; it writes only its output file.

Full rules: Sections 3 to 3.5.

## Export details

| Flag                    | Meaning                                                                                               | Default  |
| ----------------------- | ----------------------------------------------------------------------------------------------------- | -------- |
| `--db-url <connection>` | PostgreSQL connection string, best without the password (see [Database password](#database-password)) | required |
| `--input <file>`        | The file osm2pgsql imported into `features`                                                           | required |
| `--output <file>`       | The `.pbf` file to write; it must not exist yet                                                       | required |
| `--help`                | Print usage and exit 0                                                                                |          |

The database user only needs to read `features`, `osm2pgsql_properties` and `osm_transliterator_checkpoint`.

What the output holds:

- Every object of the input, in the same order, with its coordinates, members, version and timestamp unchanged, and all its tags.
- Added: every `name:<lang>:x-translit` (and `name:sr-Latn:x-translit`) key that `features` has and the file lacks, and, under the plain key (`name:<lang>`; `name:sr-Latn` for Serbian), the value of every such key the object then has, one the file already had included, where the object has no value of its own there, after the object's own tags, sorted by key. Nothing else changes.
- The input's bounding box and replication fields (timestamp, sequence number and base URL) in the header, which also says the file is sorted.
- To bring the names up to date with newer OSM data, import a newer extract, run, and export again. Don't apply the extract's change files to the output.

The `:x-translit` key stays beside each plain key the export adds, so a style can still tell generated names from human ones. The database keeps only the `:x-translit` keys, so later runs never take them as sources.

Some extracts store coordinates directly on a way's node references and omit the corresponding node objects. Export preserves these coordinates in the output PBF using `LocationsOnWays`.

Checks before the file is written (exit 1 when one fails):

- **The right file.** The newest object in the input must have the time of `osm2pgsql_properties.current_timestamp`. Every feature in `features` that has a `name:*` key must be in the file, with the same tags apart from the `:x-translit` names a run added. The file must be sorted by type and ID, as osm2pgsql needs it to be. Otherwise the export stops, naming the first feature that differs.
- **No run going or unfinished.** While a checkpoint row exists, the export stops: finish the run first. The export holds the run lock in shared mode: it can't start while a run goes, and a run can't start while an export goes. Several exports may go at once.
- **One picture of the table.** The export reads `features` in one read-only transaction (application `osm-transliterator export` in `pg_stat_activity`), so other sessions' writes during the export don't reach the file.
- **No half-written file.** The export writes `<output>.tmp` and renames it to `<output>` only after every check has passed. It removes `<output>.tmp` after a failure or a stop. It never overwrites an existing `<output>`, nor a `<output>.tmp` left behind by an export that was killed (exit 2 for both).

Summary on stdout:

```
Wrote region-named.osm.pbf
Objects copied: <objects in the file>
Features with new names: <objects whose tags changed>
Name tags added: <:x-translit keys added>
Plain name tags added: <plain keys added>
```

Quebec (149 million objects) takes about 8 minutes and 300 MB of memory. Export reports progress on stderr every 30 seconds. For XML or OPL input, `Progress: scanning ways for embedded coordinates` means the export is checking the way references. Once copying begins, the line shows counts, for example `Progress: 102,316,592 objects copied (now at nodes), 51,442 of them with new names so far`.

| Exit code | Meaning                                                                                                                    | What to do                            |
| --------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| 0         | Written, or `--help`                                                                                                       | Nothing                               |
| 1         | The input does not match `features`, a run is going or unfinished, or osmium is missing or failed                          | Fix the cause, then rerun             |
| 2         | Invalid flags, a missing input file, or an output file (or its `.tmp`) that already exists                                 | Correct the command                   |
| 3         | The database refused or lost the connection                                                                                | Rerun later                           |
| 130, 143  | Stopped by Ctrl+C (SIGINT) or SIGTERM; nothing written. A second Ctrl+C stops at once, and can leave `<output>.tmp` behind | Delete any `<output>.tmp`, then rerun |

**Serving tiles straight from PostGIS** (Martin, pg_tileserv and the like) needs no export: the names are in `features`. For example:

```sql
SELECT osm_type, osm_id, geom, coalesce(tags->>'name:fr', tags->>'name:fr:x-translit', tags->>'name') AS name_fr
FROM features
WHERE tags ? 'place';
```

## Notes for AI agents

- Never point the tool at a database whose current state you need to keep. Copy it first (`createdb -T osm osm_copy`, with no other session connected to `osm`), or use a fresh import.
- Decide what to do after a run from its exit code: 0 done, 1 fix something first, 2 fix the command, 3 rerun later (it resumes).
- A run on a real extract takes a long time. To check that things work, run it in the background, watch the progress lines on stderr (or `osm_transliterator_checkpoint`), then stop it with SIGINT or SIGTERM: it saves its position and prints the summary. Stopping is safe.
- To check that a run kept existing values, snapshot a random 1% of the rows before it:

```sql
CREATE TABLE tags_before AS SELECT osm_type, osm_id, tags FROM features TABLESAMPLE SYSTEM (1);
```

After the run, both of these must return `0`:

```sql
SELECT count(*) FROM tags_before b JOIN features f USING (osm_type, osm_id)
WHERE NOT (f.tags @> b.tags);
SELECT count(*) FROM tags_before b JOIN features f USING (osm_type, osm_id)
CROSS JOIN LATERAL jsonb_object_keys(f.tags) AS added(key)
WHERE NOT b.tags ? added.key AND added.key !~ '^name:[a-z]+(-Latn)?:x-translit$';
```

The first: every value is still there. The second: every key added is a `:x-translit` key. Drop the snapshot afterwards with `DROP TABLE tags_before;`.

- To use the names outside the database, run `osm-transliterator export` after a run has finished with exit 0. The export only reads the database.
- After a run, `osm_transliterator_checkpoint` still exists. Check `SELECT count(*) FROM osm_transliterator_checkpoint;`, which is `0` after a clean finish; don't test whether the table exists.
- In zsh, write out every flag; don't store several flags in one variable.
- Don't do a real run with npx alone, outside a folder install: npx may switch to a newer version before a resume, which the tool then refuses (exit 1).
- npm 11 hides UUIDs in `$(npm root -g)`; see [Path pitfalls](#path-pitfalls).
