# osm-transliterator

A Node.js CLI and TypeScript library that fills in missing names on OpenStreetMap features, for 52 languages, by transliterating a name the feature already has. It writes each one under its own key, `name:<lang>:x-translit`, next to the human `name:<lang>` tags, which it never changes. It works on your own local copy of OSM data in PostgreSQL. It never edits openstreetmap.org. Its `export` command then writes the names into a copy of your `.osm.pbf` file, also under the plain `name:<lang>` keys where the object has none, which tile builders and renderers can read.

Example: a town (`place=town`) whose only name tag is `name=Saint-Jérôme`, in Quebec, gets `name:fr:x-translit=Saint-Jérôme`, `name:de:x-translit=Saint-Jérôme`, `name:ru:x-translit=Сен-Жером`, `name:ka:x-translit=სენ-ჟერომ`, `name:ja:x-translit=サンジェローム`, `name:sr-Latn:x-translit=Sen Žerom`, and so on. `export` also writes them out as plain `name:fr`, `name:ru`, … where the object has none. The tool reads the name as French because Quebec's boundary relation is tagged `default_language=fr`.

## Quick facts

| Question                          | Answer                                                                                                                                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How do I install it?              | `npm install -g osm-transliterator` (Node.js 22.18 or later); see Install.                                                                                                                                                   |
| What does it read and write?      | The `features` table, built by `osm2pgsql` with this package's `import/features.lua`: it adds keys inside the `tags` jsonb column. It also keeps its progress in a second table it creates, `osm_transliterator_checkpoint`. |
| What else does it need?           | A self-hosted Nominatim, imported from the same `.pbf` file with the `extratags` style. It is only read, to find the administrative boundaries around each feature. The export also needs `osmium` (osmium-tool).            |
| How do I use the names?           | `osm-transliterator export` writes them into a copy of the `.osm.pbf` file, for Planetiler, tilemaker, an osm2pgsql rendering import or any other tool that reads OSM files; see Using the results.                          |
| Does it overwrite existing names? | No. Every generated name goes under `name:<lang>:x-translit` (`name:sr-Latn:x-translit` for Serbian), a key of its own, and only where that key is missing. Human tags, `name:sr` included, are never changed.               |
| Is it safe to stop?               | Yes, at any moment (Ctrl+C, kill, crash). Ctrl+C saves the position and prints the summary. Rerun the same command to resume from the last saved position.                                                                   |
| Is a second run safe?             | Yes. It never changes a value that is already there, and never takes a generated name as a source. It only fills languages that are still missing, for example ones skipped the first time.                                  |

## Requirements

| Tool       | Minimum / tested                                                               |
| ---------- | ------------------------------------------------------------------------------ |
| Node.js    | `>=22.18`; tested with v24.14.0                                                |
| PostgreSQL | tested with 19.0                                                               |
| PostGIS    | tested with 3.7.0 (GEOS 3.15.1)                                                |
| osm2pgsql  | flex output, 1.9 or later; tested with 2.3.1                                   |
| Nominatim  | tested with 5.3.3 (`mediagis/nominatim:5.3.3` Docker image), style `extratags` |
| osmium     | only for `export`; osmium-tool, tested with 1.19.1                             |

Exact tested versions are kept in [`docs/tested-with.md`](https://github.com/siffash/osm-transliterator/blob/main/docs/tested-with.md).

## Install

```sh
npm install -g osm-transliterator
osm-transliterator --help
```

This puts the `osm-transliterator` command on your `PATH`. The package also contains the osm2pgsql import config that Setup uses:

```sh
ls "$(npm root -g)/osm-transliterator/import/features.lua"
```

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
- An installed copy doesn't change until you update it, while npx (npm 11) checks for a newer version every time it starts. A run resumed through npx could use a different version from the one that started it.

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

## Setup

The tool needs two things built from **the same** `.pbf` extract: a PostgreSQL table for the features, and a Nominatim instance for the boundaries around them. The examples use the database name `osm` and the file `region-latest.osm.pbf` (for example a [Geofabrik](https://download.geofabrik.de/) extract); use your own names.

### 1. Create the database and enable PostGIS

PostGIS must be enabled **before** the import. `CREATE EXTENSION postgis` needs a superuser (PostGIS is not a trusted extension).

```sh
createdb osm
psql -d osm -c 'CREATE EXTENSION IF NOT EXISTS postgis;'
```

### 2. Import the features

```sh
osm2pgsql -O flex -S "$(npm root -g)/osm-transliterator/import/features.lua" --slim --drop -d osm region-latest.osm.pbf
```

- `-S` is the import config from the global install. After a folder install, give `node_modules/osm-transliterator/import/features.lua` in that folder; in a source checkout, `import/features.lua`.
- `--slim` keeps working data in the database instead of RAM. Add `--cache <MB>` to size the node cache (a bit more than the `.pbf` size, or about 75% of RAM if that is smaller).
- `--drop` removes the working tables at the end. The tool never applies change files.
- Result: the table `features (osm_type char(1), osm_id bigint, tags jsonb, geom geometry(Geometry, 4326))` with one index, on `(osm_type, osm_id)`. It holds every tagged node and way, and every `multipolygon`, `boundary` and `waterway` relation; the tool itself picks the features in scope (see What it writes). Rows whose geometry could not be built are kept, with `geom` NULL. osm2pgsql also writes its own small `osm2pgsql_properties` table. The tool reads its `current_timestamp` (the time of the newest object in the file) to check that Nominatim was imported from the same file, so keep the table.
- Do not use your own import config: the tool depends on this exact table shape, on the 4326 projection, and on no row being dropped for bad geometry.

Check it:

```sh
psql -d osm -c 'SELECT count(*) FROM features;'
```

### 3. Run Nominatim from the same file

Nominatim must be imported with the `extratags` style, which keeps each boundary's `default_language` tag. With any other style no region language would ever be found, so the tool checks the style before it starts (see Checks the tool makes).

- **Docker** (`mediagis/nominatim`): the image defaults to the `full` style, so set `IMPORT_STYLE=extratags`.
- **Native install**: `extratags` is already Nominatim's default (`NOMINATIM_IMPORT_STYLE` in the project's `.env`); leave it.

Keep it frozen: no replication updates, and no re-import from another file, while a run (or one of its resumes) is unfinished. The tool stops when Nominatim's data date changes.

With Docker (put the `.pbf` file in `/path/to/osm-data`; the first start imports it, which takes a while):

```sh
docker run -d --name nominatim \
  --shm-size=1g \
  -e PBF_PATH=/osm-data/region-latest.osm.pbf \
  -e IMPORT_STYLE=extratags \
  -e FREEZE=true \
  -v /path/to/osm-data:/osm-data:ro \
  -v nominatim-data:/var/lib/postgresql/16/main \
  -p 8080:8080 \
  mediagis/nominatim:5.3.3
```

Follow the import with `docker logs -f nominatim`. Later starts: `docker start nominatim`.

### 4. Check the setup

```sh
curl -s 'http://localhost:8080/status?format=json'
```

Expect `"status":0` and `"message":"OK"`. Right after a start Nominatim may refuse connections for a short while; retry.

Check that `default_language` survived the import, using a boundary relation in your extract that has the tag (Quebec is `R61549`):

```sh
curl -s 'http://localhost:8080/lookup?osm_ids=R61549&extratags=1&format=jsonv2' | grep -o '"default_language": *"[^"]*"'
```

Expect `"default_language": "fr"`. Nominatim writes a space after the colon inside `extratags`, so a pattern without ` *` matches nothing.

## Run

```sh
osm-transliterator --db-url postgresql://localhost/osm --nominatim-url http://localhost:8080
```

After a folder install, use `npx osm-transliterator` from that folder in place of `osm-transliterator`; in a source checkout, `node dist/cli.mjs`.

The database user in `--db-url` must be able to read and update `features`, and to create a table in the database (the checkpoint table, created on the first run).

### Database password

A password in `--db-url` (`postgresql://mapper:secret@db.example.org/osm`) shows in the process list (`ps`) for every user of the machine while the run goes, and it stays in your shell history. Leave it out of the URL, and give it the way `psql` takes it:

- **`~/.pgpass`** (best): add a line per connection with an editor, `host:port:database:user:password`, where `*` matches anything (for a Unix socket, the host is the socket directory). The file must be readable only by you (`chmod 600 ~/.pgpass`); otherwise it is ignored, with a warning. `PGPASSFILE` names another file; on Windows it is `%APPDATA%\postgresql\pgpass.conf`. With the line `db.example.org:5432:osm:mapper:secret`, run with `--db-url postgresql://mapper@db.example.org/osm`.

- **`PGPASSWORD`**: other users can't see it in `ps`, but PostgreSQL advises against it, since some systems show a process's environment to other users. Set it without a trace in your history, for example with `read -rs PGPASSWORD && export PGPASSWORD` in bash or zsh.

A password in `--db-url` still works, and comes first, then `PGPASSWORD`, then the file. While `PGPASSWORD` is set, even to nothing, the file is not read. When the database asks for a password and none of them has one, the run stops with exit 1: `The database asks for a password, and none was given: …`. The same holds for `export`.

### Flags

| Flag                    | Meaning                                                                                      | Default  |
| ----------------------- | -------------------------------------------------------------------------------------------- | -------- |
| `--db-url <connection>` | PostgreSQL connection string, best without the password (see Database password)              | required |
| `--nominatim-url <url>` | Base URL of your Nominatim                                                                   | required |
| `--include-poi`         | Also process `amenity`, `shop`, `tourism`, `office`, `craft`, `healthcare` features          | off      |
| `--target-langs <list>` | Only fill these languages, comma-separated base codes, e.g. `fr,de,sr`                       | all 52   |
| `--batch-size <n>`      | Features per batch: written together in one statement, position saved after each batch       | 500      |
| `--concurrency <n>`     | Worker threads for transliteration; `1` means none. Database writes are always one at a time | 2        |
| `--help`                | Print usage and exit 0                                                                       |          |

Rules:

- `--target-langs` is trimmed, lower-cased, de-duplicated and sorted (`" FR,de ,fr"` is accepted as `de,fr`). An empty list, an empty item (`fr,,de`), an unknown code, or a code with a suffix (`sr-Cyrl`) is an error.
- `--batch-size` and `--concurrency` must be whole numbers of at least 1.
- `--concurrency` defaults to 2, not to the number of cores. Each worker holds its own copy of the transliteration dictionaries: a run on Quebec used about 1 GB of memory at 2 and 2 GB at 8. Above 2 or 3 workers, Nominatim limits the speed, so more workers only cost memory; the progress lines say when more workers would help (see Progress). `1` is much slower (about a third of the speed on Quebec), because transliteration then holds up the Nominatim lookups.
- `--nominatim-url` must start with `http://` or `https://`.
- Unknown flags and positional arguments are errors.
- All flag errors happen before the database is touched.

### Examples

Only a few languages, without worker threads:

```sh
osm-transliterator --db-url postgresql://localhost/osm --nominatim-url http://localhost:8080 --target-langs en,de,ru,ka,sr --concurrency 1
```

zsh (the macOS default shell) does not split an unquoted variable into words, so `osm-transliterator $FLAGS` passes all flags as one argument and fails with `Unknown option`. Write the flags out, or use a zsh array.

### Output and exit codes

- **stdout**: only the summary, at the end or after a stop by Ctrl+C or SIGTERM (or the usage, for `--help`).
- **stderr**: a progress line every 30 seconds (see Progress); errors; each Nominatim retry, and the request that answers after one; transliteration errors as they happen: the first 10 per language pair, then one line saying that further failures of that pair are only counted; and, on Ctrl+C or SIGTERM, a line saying that the run is stopping.

| Exit code | Meaning                                                                                                                                                                 | What to do                                           |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 0         | Clean finish, or `--help`                                                                                                                                               | Nothing                                              |
| 1         | A failure that a plain rerun would most likely hit again (see "A failure stops the run" and "Checks the tool makes" below)                                              | Fix the cause, then rerun the same command to resume |
| 2         | Invalid flags, or flags that differ from the saved position. No names were written                                                                                      | Correct the command                                  |
| 3         | Nominatim still failing after 5 minutes of retries, the database refused or lost the connection, or `features` stayed locked by another session for 5 minutes           | Rerun the same command later; it resumes             |
| 130, 143  | Stopped by Ctrl+C (SIGINT) or SIGTERM: the position is saved and the summary printed. A second Ctrl+C stops at once, without a summary, keeping the position saved last | Rerun the same command to resume                     |

After exit 3, stderr has a second line: `This looks temporary: rerun the same command later; it continues from the last saved position, if there is one.` A wrong host or port in `--db-url` or `--nominatim-url` also gives exit 3, so a script that reruns on 3 should give up after a few tries:

```sh
for attempt in 1 2 3 4 5 6; do
  osm-transliterator --db-url postgresql://localhost/osm --nominatim-url http://localhost:8080
  code=$?
  [ "$code" -eq 3 ] || break
  [ "$attempt" -lt 6 ] && sleep 300
done
echo "exit: $code"
```

Summary, as printed on a small test database:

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
- `Boundaries left out of the default_language lookup …` appears only when it has something to count: the administrative boundaries that Nominatim gave without an OSM ID or a numeric `admin_level`, so their `default_language` could not be read, counted per `admin_level` (`unknown` when there is none).
- `Features without a country boundary` appears only when it has something to count: Nominatim gave no country code, or `features` holds no country relation for it. It is large on a database without the country relation, which is normal for a hand-made test database.
- `Features processed` counts the in-scope features done.
- The counts are saved with the position, so after a resume they cover the whole run, and the first line is `Resumed run: the counts below include the work saved before the resume.` One exception: names written after the last saved position by a run that stopped without saving it (a crash, a kill, a failure, a second Ctrl+C) are usually left out.
- After a stop by Ctrl+C or SIGTERM, the first line is `Stopped before the end: the counts below cover the work up to the saved position. Rerun the same command to resume.`

### Progress

Every 30 seconds, a line on stderr says how far the run is:

```
Progress: 1,500,000 of 12,000,000 features (12.5%), 250 features/second, about 11 h 40 min left
```

- The first number counts the features done, those before a resume included; the second, the features in scope. The rate is this run's average, and the time left is worked out from it.
- The features in scope are counted in the background when the run starts (about 12 seconds on Quebec). Until then the line reads `Progress: 600 features done (still counting the features in scope), 20 features/second`. If the count fails, a line says so, and the next lines give no total and no time left.
- No line comes while one feature takes longer, such as while Nominatim is retried (each retry has a line of its own).
- When transliteration held the run up for at least 10% of the time since the line before, the line ends with a hint: `(transliteration held it up 39% of the time: try --concurrency 3)`. Another worker helps only if a core is free for it; check the features/second after the change. No hint means Nominatim or the database sets the pace, and more workers would only cost memory.

The tool also saves its position after each batch of `--batch-size` features in a one-row table:

```sh
psql -d osm -c 'SELECT osm_type, osm_id, flags, updated_at FROM osm_transliterator_checkpoint;'
```

Features are processed in a fixed order: nodes (`N`), then relations (`R`), then ways (`W`), by `osm_id` within each type. `updated_at` changing means the run is moving. Every in-scope feature that has a geometry costs one Nominatim `/reverse` call (boundary details are cached). Up to 8 calls are made at once, for the next features in order, and each batch is transliterated and written while the next one is being located. For scale: Quebec (12.5 million rows imported, 680,891 features in scope) took about 25 minutes with `--concurrency 2`, at about 470 features/second.

## Stopping, resuming, restarting

- **Stop**: Ctrl+C or kill, at any moment. No data is lost: the position is saved only after every write it covers has finished.
  - The first Ctrl+C (SIGINT), or a plain `kill` (SIGTERM), stops the run cleanly: the feature in progress is finished (or, while it waits for Nominatim, dropped, to be done again on resume), the position is saved, the summary is printed, and the exit code is 130 (143 for SIGTERM). Waiting for a write or a check to finish can take a moment.
  - A second Ctrl+C stops at once, keeping the position saved last, without a summary. So do `kill -9` and a crash.
- **Resume**: run the same command again with the same `--include-poi` and `--target-langs`, on the same inputs (see Checks the tool makes). `--batch-size` and `--concurrency` may differ.
- **Different flags while a position is saved**: refused with exit 2 and a message naming both flag sets. Either rerun with the saved flags, or delete the position to start over:

```sh
psql -d osm -c 'DELETE FROM osm_transliterator_checkpoint;'
```

- **Different inputs while a position is saved**: refused with exit 1 and a message naming what changed (see Checks the tool makes).
- **Clean finish**: the saved row is deleted (the table stays, empty).
- **Nominatim hiccups are retried**: when a request can't connect, times out (60 seconds) or gets HTTP 429 or 5xx, the tool waits and tries again, 10 times: 1, 2, 4, 8, 15, 30 seconds, then 1 minute four times. That is about 5 minutes of waiting, plus the requests' own time (up to about 16 minutes when every try times out). Each retry is a line on stderr, ending in `; retry 3 of 10 in 4 s`. If Nominatim answers, the run goes on; if not, it stops with exit 3.
- **A failure stops the run**: a Nominatim error that a retry can't fix (another HTTP error, a malformed reply, a certificate error on `https`, a port that Node's `fetch` refuses to use, such as 6000), Nominatim still failing after its retries, a failed database write, a lost database connection (not retried), a crashed worker. Nothing is skipped. An error while handling one feature starts with that feature's type and ID (e.g. `N13308608377: Nominatim GET … request failed: fetch failed (cause: ECONNREFUSED; connect ECONNREFUSED ::1:8080; connect ECONNREFUSED 127.0.0.1:8080) (still failing after 10 retries over 5 min 1 s)`); a failed write starts with `Writing names to <n> features:`. Fix the cause if there is one, then rerun the same command to resume. The exit code says which kind of failure it was (see Output and exit codes).
- **A transliteration library error never stops the run**: that one name in that one language is skipped, counted, and reported on stderr.

### Checks the tool makes

Names already written are never replaced, so a run made with the wrong inputs could only be undone by a fresh import. The tool therefore checks its inputs, and stops with exit 1 before it writes anything when one is wrong:

- **One run per database.** Each run holds a PostgreSQL advisory lock on its database until it ends. A second run on the same database stops at once, naming the PostgreSQL backend pid of the run that holds the lock. An export (see Using the results) holds the same lock in shared mode, so a run can't start while an export goes either, and an export can't start while a run goes. If the connection holding the lock is lost, the run stops at its next write or checkpoint, with exit 3; if its second connection (below) is lost, at its next write.
- **No other writer to `features`.** Once the same-extract check below has passed, the run holds `features` in `SHARE` mode until it ends, on two connections of its own (both shown as application `osm-transliterator run lock` in `pg_stat_activity`). Reading `features` stays possible, but any other session's `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `COPY` or `DROP` on it has to wait. The run's own writes go through whichever connection holds `features`, each committed at once. Before that commit, the other connection already asks for `features`, so it takes the lock over ahead of any session that asked later: `features` is never free while the run goes on. Before every commit the run also looks for a session waiting to write; if there is one, it undoes its own unfinished write and stops with exit 1, naming that session's pid, user, application and query. The run also refuses to start while another session has an unfinished write to `features`. It reads `features` through the connection that holds it, so a session waiting to `DROP` or `TRUNCATE` it cannot make the run hang.
- **Same extract.** At the start, `osm2pgsql_properties.current_timestamp` in the database must equal `data_updated` from Nominatim's `/status`. Nominatim takes that date from its own osm2pgsql import, so the two match only when both were imported from the same file and Nominatim has not been updated since. A database without `osm2pgsql_properties` (osm2pgsql older than 1.9, or a table made by hand) is refused.
- **Nominatim's import style.** At the start, the tool takes the administrative boundary relation with the lowest ID that has a name, a geometry and a `default_language` in `features`, and asks Nominatim's `/lookup` for it. If Nominatim gives no `default_language` for it, Nominatim was not imported with the `extratags` style, and the run stops. If Nominatim does not know that relation at all, the tool only prints a warning on stderr and goes on. If no boundary in `features` has a `default_language`, there is nothing to check.
- **Nothing changes during the run.** The data date is checked again before every checkpoint is saved, and before the checkpoint is deleted at the end, together with the identity of the `features` table, which a re-import or a restore changes. When either changed, the run stops and the checkpoint stays at its last position.
- **Nothing changes between resumes.** The checkpoint row also stores, in its `inputs` column, the data date, the identity of the `features` table, and the name and version of every installed package that can change the names written (this package and its transliteration libraries, recursively; not `pg`, `pg-connection-string` or `pgpass`, which only connect to the database). A resume is refused when any of them differs, with a message naming each change. A row saved by an earlier version of the tool, which stored no inputs and no counts, is refused too, and so is one saved by an earlier version's run without `--prefixed`, which wrote plain `name:<lang>` keys (that flag is gone: every name now goes under its `:x-translit` key).

Either put back what changed and rerun the same command to resume, or start over: delete the checkpoint row (`DELETE FROM osm_transliterator_checkpoint;`) and run again on a fresh import of `features`.

Side effects of these locks:

- On its two own connections the run turns off `idle_session_timeout`, `idle_in_transaction_session_timeout` and `transaction_timeout` (those the server has), so that a server-wide setting cannot end the run's locks while it waits for Nominatim.
- Every connection of the run waits at most 5 minutes for any lock; then the run stops with exit 3, so it never hangs on a lock.
- Autovacuum skips `features` while a run is going (it does not wait for locks), and catches up after the run. A manual `VACUUM` or `ANALYZE` of `features`, and an anti-wraparound autovacuum, wait for the run instead, and can make the run wait for them in turn: after 5 minutes of waiting for `features`, the run stops with exit 3, naming the sessions in its way.
- Between a stopped run and its resume nothing is held: other sessions can write to `features` then, and the resume reads it as it finds it (the checks above still catch a re-import).

What is still up to you:

- To regenerate names after changing inputs (a new extract, a new library version), start from a fresh import: names already written, the tool's own included, are never replaced.

## What it writes

- **Scope.** Features with a `name` or any `name:*` key, and at least one of: `place`, `boundary=administrative`, `natural`, `highway`, `waterway` (or a `type=waterway` relation), `historic`, `leisure`, `man_made`, `aeroway`, `railway`. With `--include-poi`, also `amenity`, `shop`, `tourism`, `office`, `craft`, `healthcare`. No other feature is changed.
- **Source language.** Taken, in order, from: the nearest boundary's `default_language` (or the country's single official language when no boundary has one); a single `name:<lang>` tag equal to `name`; the letters of `name`; a fixed order of the feature's own language tags (the list under Supported languages); and last, a guess from the letters of a tag whose script does not fit its language. A feature where none of these finds anything gets no write at all (`features with no usable source name` in the summary).
- **Keys.** Every name is written as `name:<lang>:x-translit` (Serbian: `name:sr-Latn:x-translit`), only where that key is missing. A language counts as present, and gets nothing, when it has a valid `name:<lang>` tag (or a variant such as `name:de-AT`) or its `:x-translit` key. A value that fails its language's script check, such as a pinyin `name:zh`, makes the language missing: the generated name then goes next to it, and the mapper's value stays.
- **Copy-back.** The source language itself gets the source text as `name:<source>:x-translit`, when it has no valid name of its own (for example when the source was the bare `name`). Not for `sr`, which has its own rule.
- **Other languages.** A missing language with a non-Latin script is transliterated from an existing tag in the same script when the feature has one (e.g. `name:uk` from `name:ru`), otherwise from the source. Latin-script languages always come from the source: most keep a Latin name unchanged, while `az`, `lt`, `lv`, `sq` and `sr` re-spell it by its pronunciation in the source language.
- **Serbian.** The output is Latin script, under `name:sr-Latn:x-translit`. A Cyrillic `name:sr*` tag (or a Cyrillic `name`, where the region's languages include Serbian) is converted to Latin; the Cyrillic tag stays as it is. Where a Latin `name:sr*` tag already exists, nothing is done. Otherwise the Serbian name is filled like the other Latin-script languages.
- **Never written**: `not:name*`, `old_name*`, any column of `features` other than `tags`, any table other than `features` and `osm_transliterator_checkpoint`, anything in Nominatim. The export writes nothing to the database; it writes only its output file.

Full rules: [`docs/spec/`](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/README.md), sections 3 to 3.5.

## Using the results

The names end up in `features`, a table that only this tool creates. To use them with other tools, export them into a copy of the `.osm.pbf` file that `features` was imported from, once a run has finished:

```sh
osm-transliterator export --db-url postgresql://localhost/osm --input region-latest.osm.pbf --output region-named.osm.pbf
```

Then give `region-named.osm.pbf` to your tile builder or renderer in place of the original: Planetiler, tilemaker, an OpenMapTiles build, or an osm2pgsql import with your own rendering style. A style that reads `name:<lang>` picks up the new names with no change.

The export needs `osmium` on `PATH` (Homebrew: `brew install osmium-tool`; Debian and Ubuntu: `apt install osmium-tool`). It doesn't need Nominatim. The database user only needs to read `features`, `osm2pgsql_properties` and `osm_transliterator_checkpoint`.

**Never upload the output to openstreetmap.org.** Its names are generated, which OpenStreetMap's rules on imports and automated edits do not allow.

| Flag                    | Meaning                                                                         | Default  |
| ----------------------- | ------------------------------------------------------------------------------- | -------- |
| `--db-url <connection>` | PostgreSQL connection string, best without the password (see Database password) | required |
| `--input <file>`        | The file osm2pgsql imported into `features`                                     | required |
| `--output <file>`       | The `.pbf` file to write; it must not exist yet                                 | required |
| `--help`                | Print usage and exit 0                                                          |          |

What the output holds:

- Every object of the input, in the same order, with its coordinates, members, version and timestamp unchanged, and all its tags.
- Added: every `name:<lang>:x-translit` (and `name:sr-Latn:x-translit`) key that `features` has and the file lacks, and, under the plain key (`name:<lang>`; `name:sr-Latn` for Serbian), the value of every such key the object then has, one the file already had included, where the object has no value of its own there, after the object's own tags, sorted by key. Nothing else changes.
- The input's bounding box and replication fields (timestamp, sequence number and base URL) in the header, which also says the file is sorted.
- To bring the names up to date with newer OSM data, import a newer extract, run, and export again. Don't apply the extract's change files to the output.

**Generated names under their own keys.** A run writes the names under `name:<lang>:x-translit` (`name:sr-Latn:x-translit` for Serbian). The export writes each such value under the plain key too (`name:<lang>`; `name:sr-Latn` for Serbian), only where the object has no value of its own there, and keeps the `:x-translit` key beside it, so a style can still tell generated names from human ones. The database keeps only the `:x-translit` keys, so later runs never take them as sources.

**Serving tiles straight from PostGIS** (Martin, pg_tileserv and the like) needs no export: the names are in `features`. For example:

```sql
SELECT osm_type, osm_id, geom, coalesce(tags->>'name:fr', tags->>'name:fr:x-translit', tags->>'name') AS name_fr
FROM features
WHERE tags ? 'place';
```

Checks before the file is written (exit 1 when one fails):

- **The right file.** The newest object in the input must have the time of `osm2pgsql_properties.current_timestamp`. Every feature in `features` that has a `name:*` key must be in the file, with the same tags apart from the `:x-translit` names a run added. The file must be sorted by type and ID, as osm2pgsql needs it to be. Otherwise the export stops, naming the first feature that differs. So does a database filled by an earlier version of the tool without `--prefixed`, which wrote plain `name:<lang>` keys: re-import it and run again.
- **No run going or unfinished.** While a checkpoint row exists, the export stops: finish the run first. The export holds the run lock (see Checks the tool makes) in shared mode: it can't start while a run goes, and a run can't start while an export goes. Several exports may go at once.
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

For scale: Quebec (149 million objects) takes about 8 minutes and 300 MB of memory. On stderr, every 30 seconds: `Progress: 102,316,592 objects copied (now at nodes), 51,442 of them with new names so far`.

| Exit code | Meaning                                                                                                                    | What to do                            |
| --------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| 0         | Written, or `--help`                                                                                                       | Nothing                               |
| 1         | The input does not match `features`, a run is going or unfinished, or osmium is missing or failed                          | Fix the cause, then rerun             |
| 2         | Invalid flags, a missing input file, or an output file (or its `.tmp`) that already exists                                 | Correct the command                   |
| 3         | The database refused or lost the connection                                                                                | Rerun later                           |
| 130, 143  | Stopped by Ctrl+C (SIGINT) or SIGTERM; nothing written. A second Ctrl+C stops at once, and can leave `<output>.tmp` behind | Delete any `<output>.tmp`, then rerun |

## Supported languages

The 52 codes, in the fixed order used to pick a source from a feature's own tags:

```
fi, ka, tr, az, sr, hr, bs, mk, id, ms, sq, hy, es, it, cs, sk, lv, lt, et, ro, bg, kk, tg, hu, pl, sl, vi, ko, hi, mt, ca, pt, de, nl, uk, ru, el, sv, no, lb, is, bn, da, fr, en, th, ur, fa, ar, he, zh, ja
```

Transliteration is done by [`transliterate-any-to-any`](https://github.com/siffash/transliterate-any-to-any), always with an explicit source language and `spelling: 'established'`.

## Library API

The package also works as a library, with no database and no worker threads. It does for your features what a run does:

- `createLocator({ nominatimUrl })` finds where a feature is: its boundary chain and country code, read from Nominatim as a run reads them.
- `transliterateFeatures(list, options?)` works out which names are missing, transliterates them, and gives back each feature's tags with the new names added. `transliterateFeature(feature, location, options?)` does the same for one feature.
- `planFeature(feature, location, options?)` only works out which names are missing, with no network and no transliteration, for code that transliterates or writes the names itself.

```sh
npm install osm-transliterator
```

The examples are ES modules with top-level `await` (for example `.mts` files).

```ts
import { createLocator, transliterateFeature } from "osm-transliterator";

const locate = createLocator({ nominatimUrl: "http://localhost:8080" });
const feature = { osmType: "N" as const, osmId: 1, tags: { place: "town", name: "Saint-Jérôme" } };
const location = await locate(45.7804, -74.0036);
const { tags, added, noPrimarySource } = await transliterateFeature(feature, location);
```

With the Quebec Nominatim of Setup, `location` is `{ chain: [{ id: "R7698652" }, { id: "R7698648" }, { id: "R8098885" }, { id: "R61549", defaultLanguage: "fr" }], countryCode: "ca" }`: Quebec's `default_language=fr` makes `name` French. Then `noPrimarySource === false`, `added` holds 52 `:x-translit` keys, among them `"name:fr:x-translit": "Saint-Jérôme"`, `"name:ru:x-translit": "Сен-Жером"` and `"name:sr-Latn:x-translit": "Sen Žerom"`, and `tags` is the feature's own tags plus `added`.

To fill many features, locate them, then pass them to `transliterateFeatures` a few hundred at a time (`myFeatures` stands for your own list of features with their coordinates):

```ts
const located = [];
for (const { feature, lat, lon } of myFeatures) {
  located.push({ feature, location: await locate(lat, lon) });
}
const { features, skipped, warnings } = await transliterateFeatures(located);
```

`features[i]` belongs to `located[i]`. One call asks for each language pair once, for every feature in the list, so a list of 500 is about 7 times as fast as 500 calls of `transliterateFeature` (about 380 against 55 features a second on a laptop, one thread). A feature without coordinates gets `{ chain: [] }` as its location.

`planFeature`, `transliterateFeature` and `transliterateFeatures` do **not** check scope (see What it writes): they handle any feature they are given. Pass only the features you want filled.

### `createLocator(options)`

It returns `locate(lat, lon, signal?)`, which resolves to the feature's location, `{ chain, countryCode? }` (below).

- `nominatimUrl` (required): the base URL of your Nominatim, imported with the `extratags` style (Setup, step 3); with another style no boundary has a `default_language`. Use your own Nominatim, as for a run: each feature costs a `/reverse` request, and the public `nominatim.openstreetmap.org` allows at most one request per second.
- `findCountryBoundary` (optional): `async (countryCode) => ({ id, defaultLanguage? })`, or `undefined` when there is none. Nominatim gives the country without its OSM ID, so a run finds the country's boundary relation in the database. Without this option the chain has no country item, and only the country code is used. The result then differs from a run's only for a feature that no nearer boundary gives a `default_language`, in a country whose relation has one. With the database of Setup:

  ```ts
  import pg from "pg";

  const pool = new pg.Pool({ connectionString: "postgresql://localhost/osm" });
  const findCountryBoundary = async (countryCode: string) => {
    const { rows } = await pool.query(
      `SELECT osm_id, tags->>'default_language' AS default_language FROM features
       WHERE osm_type = 'R' AND tags->>'boundary' = 'administrative' AND btrim(tags->>'admin_level') = '2'
         AND (upper(btrim(tags->>'ISO3166-1:alpha2')) = $1 OR upper(btrim(tags->>'ISO3166-1')) = $1)
       ORDER BY osm_id LIMIT 1`,
      [countryCode.toUpperCase()],
    );
    if (rows.length === 0) return undefined;
    const id = `R${rows[0].osm_id}`;
    return rows[0].default_language === null
      ? { id }
      : { id, defaultLanguage: rows[0].default_language };
  };
  ```

- `warn` (optional): `(line) => void`, called with a line for each retry (below), and with one when a retried request is answered. Left out, retries are silent.
- `retryDelaysMs` (optional): the waits before each retry, in milliseconds (below). `[]` means no retry: fail at once.
- `fetch` (optional): a `fetch` to use instead of Node's own.

Make one locator and reuse it: it remembers boundary details, `default_language` values and country boundaries, so only `/reverse` is asked for every feature.

Nominatim hiccups are retried as in a run (see Stopping, resuming, restarting): a request that can't connect, times out or gets HTTP 429 or 5xx is tried again, by default 10 times over about 5 minutes (`retryDelaysMs` changes that). After that `locate` rejects with a `NominatimUnavailableError` (exported), which means "try again later". Any other failure rejects with a plain `Error`. When `signal` is aborted, `locate` stops at once and rejects with the signal's reason. A point where Nominatim has no data gives `{ chain: [] }`.

### `transliterateFeatures(list, options?)` and `transliterateFeature(feature, location, options?)`

`transliterateFeatures` takes a list of `{ feature, location }` and resolves to `{ features, skipped, warnings }`:

- `features`: one item per list item, in the same order, each with:
  - `tags`: the feature's tags with the new ones added. It never replaces a tag the feature has, and it never changes `feature`.
  - `added`: only the new tags. Every key is a `:x-translit` key (see What it writes).
  - `noPrimarySource`: `true` when the feature has no usable source name. Nothing is added then.
- `skipped`: `{ validation, emptyResult, transliterationError }`, the names left out over the whole list, counted as a run's summary counts them (see Output and exit codes).
- `warnings`: the lines a run would print on stderr for a failed transliteration.

`transliterateFeature` resolves to one feature's `{ tags, added, noPrimarySource, skipped, warnings }`.

A name whose transliteration fails is skipped and counted, never a rejection; the other names are still added. A list with the same feature twice (same type and ID) rejects with a `RangeError` before anything is transliterated. Both transliterate with the copy of `transliterate-any-to-any` that `osm-transliterator` installs, as a run does.

### `options`

`planFeature`, `transliterateFeature` and `transliterateFeatures` take the same `options`, `{ targetLangs?: readonly Language[] }`, which does what `--target-langs` does:

- Left out: all 52 languages.
- Given: only these languages are planned and written, the copy-back of the feature's source language included (see What it writes). `sr` means `name:sr-Latn:x-translit`. Order and repeats don't matter. `[]` plans nothing.
- The codes are the lower-case ones under Supported languages, also exported as `SUPPORTED_LANGUAGES`. TypeScript rejects other codes through the `Language` type; at run time, any other code, upper case included, throws a `RangeError` that names it, and a `targetLangs` that is not an array (such as `"fr,de"`) throws a `TypeError`.

### The location

`{ chain, countryCode? }`, which `locate` builds. To build one yourself:

- `chain`: the administrative boundaries containing the feature, **nearest first**, the country last. `id` is the OSM type letter and ID, like `R61549`; `defaultLanguage` is the boundary's raw `default_language` tag, when it has one.
- `countryCode`: the lower-case ISO 3166-1 alpha-2 code, used when no boundary has a `default_language`.
- `{ chain: [] }` means "location unknown": the feature's own tags decide alone.

### `planFeature(feature, location, options?)`

It returns `{ fills, directWrites, noPrimarySource }` at once. `transliterateFeatures` is `planFeature` for each feature followed by these steps; code that does them itself needs all of them:

- `directWrites`: values to write as they are (copy-backs, Serbian values). `countsFor` is the language the write counts towards.
- `fills`: values to produce with `transliterate(fill.text, { from: fill.fromLanguage, to: fill.toLanguage, spelling: "established" })` from `transliterate-any-to-any`, under `fill.key`. They are **not yet** script-checked: first drop any where `validateLanguage(fill.fromLanguage, fill.text)` is false, and drop empty results after.
- Write each key only where the feature does not have it, not even with a blank value: `planFeature` plans a name for a blank `:x-translit` value, as a run does, and the run's write then leaves the blank value in place.
- `noPrimarySource: true` means there is nothing to write.

`fill.fromLanguage`, `fill.toLanguage` and `countsFor` are typed `Language`, the language codes `transliterate-any-to-any` takes. To call that library yourself, install the same version `osm-transliterator` uses, or another version can give other results:

```sh
npm install transliterate-any-to-any
npm ls transliterate-any-to-any
```

`npm ls` must show a single version, with the copy under `osm-transliterator` marked `deduped`. If it lists two versions, install the one listed under `osm-transliterator` (`npm install transliterate-any-to-any@<that version>`).

### Exports

- Functions: `createLocator`, `transliterateFeatures`, `transliterateFeature`, `planFeature`.
- Values: `SUPPORTED_LANGUAGES` (the 52 codes, in the order of Supported languages) and the `NominatimUnavailableError` class.
- Types: `Feature`, `OsmType`, `FeatureLocation`, `BoundaryChainItem`, `PipelineOptions`, `Language`, `LocatedFeature`, `FeaturesTransliteration`, `FeatureNames`, `FeatureTransliteration`, `SkippedNames`, `PipelineResult`, `Fill`, `DirectWrite`, `LocatorOptions`, `Locate`, `FindCountryBoundary`, `CountryBoundary`, `Fetch`.

The database, export and worker-pool code is internal; the CLI is its only consumer.

## Notes for AI agents

- Never point the tool at a database whose current state you need to keep. Copy it first (`createdb -T osm osm_copy`, with no other session connected to `osm`), or use a fresh import.
- Decide what to do after a run from its exit code: 0 done, 1 fix something first, 2 fix the command, 3 rerun later (it resumes). Lines on stderr ending in `retry <n> of 10 in <wait>` are not errors; the run is waiting for Nominatim.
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
- To read Nominatim JSON with `grep`, allow a space after the colon (`'"key": *"[^"]*"'`), or use `jq`.
- Homebrew's `postgresql@N` is keg-only: put `$(brew --prefix)/opt/postgresql@N/bin` on `PATH` (`/opt/homebrew/...` on Apple Silicon, `/usr/local/...` on Intel) before using `psql`, `createdb` or `pg_ctl`.
- Don't do a real run with npx alone, outside a folder install: npx may switch to a newer version before a resume, which the tool then refuses (exit 1). Use an installed copy (see Install).
- npm 11 replaces any UUID in its output with `***`. So when npm's global folder has a UUID in its path (for example a per-session temporary folder set as npm's `prefix`), `$(npm root -g)` gives a broken path. Check it with `ls` before passing it to osm2pgsql.
- The `docs/` folder is not in the npm package; its links here go to the GitHub repository.

## Development

| Command                                                        | What it does                                                                     |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `npm run build`                                                | Build `dist/` with tsdown (`index.mjs`, `cli.mjs`, `transliteration-worker.mjs`) |
| `npm run typecheck`                                            | Type-check with `tsc`                                                            |
| `npm run lint`                                                 | ESLint, no warnings allowed                                                      |
| `npm run format:check`                                         | Prettier check                                                                   |
| `npm run test:run`                                             | Unit tests, once (`npm test` starts watch mode)                                  |
| `NOMINATIM_URL=http://localhost:8080 npm run test:integration` | Build, then integration tests                                                    |

Integration tests need:

- a local PostgreSQL with PostGIS that the current OS user reaches without a password, as a superuser (the tests create their own temporary databases, enable PostGIS in them, and drop them);
- `osm2pgsql` and `osmium` on `PATH`;
- `NOMINATIM_URL` pointing at a Nominatim built from a Quebec extract (the tests use Quebec places). Without it, two test files fail with `Set NOMINATIM_URL to the Task 10 Nominatim instance`.

Layout:

- `src/core/`: the pure algorithm.
- `src/adapter/`: PostgreSQL, Nominatim, the worker pool, osmium and the OPL and PBF formats.
- `src/main.ts`, `src/cli.ts`, `src/cli-common.ts`: the CLI; `src/export.ts`: its export command.
- `import/features.lua`: the osm2pgsql config.
- `test/`: fixtures and the test schema (`test/setup.sql`).
- `docs/spec/`: the specification.
- `docs/plan/`: the build plan.
