# osm-transliterator

A Node.js CLI and TypeScript library that fills in missing `name:<lang>` tags on OpenStreetMap features, for 52 languages, by transliterating a name the feature already has. It works on your own local copy of OSM data in PostgreSQL. It never edits openstreetmap.org.

Example: a town (`place=town`) whose only name tag is `name=Saint-Jérôme`, in Quebec, gets `name:fr=Saint-Jérôme`, `name:de=Saint-Jérôme`, `name:ru=Сен-Жером`, `name:ka=სენ-ჟერომ`, `name:ja=サンジェローム`, `name:sr=Sen Žerom`, and so on. The tool reads the name as French because Quebec's boundary relation is tagged `default_language=fr`.

## Quick facts

| Question                          | Answer                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How do I install it?              | `npm install -g osm-transliterator` (Node.js 22.18 or later); see Install.                                                                                                                                                                                                                                                                        |
| What does it read and write?      | The `features` table, built by `osm2pgsql` with this package's `import/features.lua`: it adds keys inside the `tags` jsonb column. It also keeps its progress in a second table it creates, `osm_transliterator_checkpoint`.                                                                                                                      |
| What else does it need?           | A self-hosted Nominatim, imported from the same `.pbf` file with the `extratags` style. It is only read, to find the administrative boundaries around each feature.                                                                                                                                                                               |
| Does it overwrite existing names? | No, with one exception, plain `name:sr`, and only when the tool has a Serbian value for it (usually a Cyrillic name converted to Latin): a Cyrillic `name:sr` is replaced after the original is copied to `name:sr-Cyrl`; a blank one, or one with no Latin or Cyrillic letters, is replaced without a copy. A Latin `name:sr` is never replaced. |
| Is it safe to stop?               | Yes, at any moment (Ctrl+C, kill, crash). Ctrl+C saves the position and prints the summary. Rerun the same command to resume from the last saved position.                                                                                                                                                                                        |
| Is a second run safe?             | Yes. It never changes a value that is already there (apart from the `name:sr` rule above). It only fills languages that are still missing, for example ones skipped the first time.                                                                                                                                                               |

## Requirements

| Tool       | Minimum / tested                                                               |
| ---------- | ------------------------------------------------------------------------------ |
| Node.js    | `>=22.18`; tested with v24.14.0                                                |
| PostgreSQL | tested with 19.0                                                               |
| PostGIS    | tested with 3.7.0 (GEOS 3.15.1)                                                |
| osm2pgsql  | flex output, 1.9 or later; tested with 2.3.1                                   |
| Nominatim  | tested with 5.3.3 (`mediagis/nominatim:5.3.3` Docker image), style `extratags` |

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

### Flags

| Flag                    | Meaning                                                                                       | Default                     |
| ----------------------- | --------------------------------------------------------------------------------------------- | --------------------------- |
| `--db-url <connection>` | PostgreSQL connection string                                                                  | required                    |
| `--nominatim-url <url>` | Base URL of your Nominatim                                                                    | required                    |
| `--include-poi`         | Also process `amenity`, `shop`, `tourism`, `office`, `craft`, `healthcare` features           | off                         |
| `--target-langs <list>` | Only fill these languages, comma-separated base codes, e.g. `fr,de,sr`                        | all 52                      |
| `--prefixed`            | Write `name:<lang>:x-translit` instead of `name:<lang>` (for `sr`: `name:sr-Latn:x-translit`) | off                         |
| `--batch-size <n>`      | Entries per write batch, and features between checkpoints                                     | 500                         |
| `--concurrency <n>`     | Worker threads for transliteration; `1` means none. Database writes are always one at a time  | `os.availableParallelism()` |
| `--help`                | Print usage and exit 0                                                                        |                             |

Rules:

- `--target-langs` is trimmed, lower-cased, de-duplicated and sorted (`" FR,de ,fr"` is accepted as `de,fr`). An empty list, an empty item (`fr,,de`), an unknown code, or a code with a suffix (`sr-Cyrl`) is an error.
- `--batch-size` and `--concurrency` must be whole numbers of at least 1.
- `--nominatim-url` must start with `http://` or `https://`.
- Unknown flags and positional arguments are errors.
- All flag errors happen before the database is touched.

### Examples

Only a few languages, without worker threads:

```sh
osm-transliterator --db-url postgresql://localhost/osm --nominatim-url http://localhost:8080 --target-langs en,de,ru,ka,sr --concurrency 1
```

Keep generated names apart from human ones:

```sh
osm-transliterator --db-url postgresql://localhost/osm --nominatim-url http://localhost:8080 --prefixed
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
Skips:
  failed validation: 0
  no usable source (whole feature): 0
  empty transliteration result: 0
  transliteration error: 0
Ignored boundary entries per admin_level, and features without a country boundary (under country): country: 2
```

- Each total counts rows actually changed, not values attempted.
- `Transliteration errors per language pair:` follows `Skips:` only when there are any.
- The `Ignored boundary entries …` line appears only when it has something to count. The numbered keys are Nominatim boundary entries ignored for lacking an OSM ID or a numeric `admin_level`. `country` counts features that got no country boundary: Nominatim gave no country code, or `features` holds no country relation for it. It is large on a database without the country relation, which is normal for a hand-made test database.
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

The tool also saves its position every `--batch-size` features in a one-row table:

```sh
psql -d osm -c 'SELECT osm_type, osm_id, flags, updated_at FROM osm_transliterator_checkpoint;'
```

Features are processed in a fixed order: nodes (`N`), then relations (`R`), then ways (`W`), by `osm_id` within each type. `updated_at` changing means the run is moving. Every in-scope feature that has a geometry costs one Nominatim `/reverse` call, made one at a time (boundary details are cached). For scale: Quebec (12.5 million rows imported) took about 67 minutes with `--concurrency 2`.

## Stopping, resuming, restarting

- **Stop**: Ctrl+C or kill, at any moment. No data is lost: the position is saved only after every write it covers has finished.
  - The first Ctrl+C (SIGINT), or a plain `kill` (SIGTERM), stops the run cleanly: the feature in progress is finished (or, while it waits for Nominatim, dropped, to be done again on resume), the position is saved, the summary is printed, and the exit code is 130 (143 for SIGTERM). Waiting for a write or a check to finish can take a moment.
  - A second Ctrl+C stops at once, keeping the position saved last, without a summary. So do `kill -9` and a crash.
- **Resume**: run the same command again with the same `--include-poi`, `--target-langs` and `--prefixed`, on the same inputs (see Checks the tool makes). `--batch-size` and `--concurrency` may differ.
- **Different flags while a position is saved**: refused with exit 2 and a message naming both flag sets. Either rerun with the saved flags, or delete the position to start over:

```sh
psql -d osm -c 'DELETE FROM osm_transliterator_checkpoint;'
```

- **Different inputs while a position is saved**: refused with exit 1 and a message naming what changed (see Checks the tool makes).
- **Clean finish**: the saved row is deleted (the table stays, empty).
- **Nominatim hiccups are retried**: when a request can't connect, times out (60 seconds) or gets HTTP 429 or 5xx, the tool waits and tries again, 10 times: 1, 2, 4, 8, 15, 30 seconds, then 1 minute four times. That is about 5 minutes of waiting, plus the requests' own time (up to about 16 minutes when every try times out). Each retry is a line on stderr, ending in `; retry 3 of 10 in 4 s`. If Nominatim answers, the run goes on; if not, it stops with exit 3.
- **A failure stops the run**: a Nominatim error that a retry can't fix (another HTTP error, a malformed reply, a certificate error on `https`, a port that Node's `fetch` refuses to use, such as 6000), Nominatim still failing after its retries, a failed database write, a lost database connection (not retried), a crashed worker. Nothing is skipped. An error while handling one feature starts with that feature's type and ID (e.g. `N13308608377: Nominatim GET … request failed: fetch failed (cause: ECONNREFUSED; connect ECONNREFUSED ::1:8080; connect ECONNREFUSED 127.0.0.1:8080) (still failing after 10 retries over 5 min 1 s)`); a failed write names the tag key and the number of entries in the batch. Fix the cause if there is one, then rerun the same command to resume. The exit code says which kind of failure it was (see Output and exit codes).
- **A transliteration library error never stops the run**: that one name in that one language is skipped, counted, and reported on stderr.

### Checks the tool makes

Names already written are never replaced, so a run made with the wrong inputs could only be undone by a fresh import. The tool therefore checks its inputs, and stops with exit 1 before it writes anything when one is wrong:

- **One run per database.** Each run holds a PostgreSQL advisory lock on its database until it ends. A second run on the same database stops at once, naming the PostgreSQL backend pid of the run that holds the lock. If the connection holding the lock is lost, the run stops at its next write or checkpoint, with exit 3; if its second connection (below) is lost, at its next write.
- **No other writer to `features`.** Once the same-extract check below has passed, the run holds `features` in `SHARE` mode until it ends, on two connections of its own (both shown as application `osm-transliterator run lock` in `pg_stat_activity`). Reading `features` stays possible, but any other session's `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `COPY` or `DROP` on it has to wait. The run's own writes go through whichever connection holds `features`, each committed at once. Before that commit, the other connection already asks for `features`, so it takes the lock over ahead of any session that asked later: `features` is never free while the run goes on. Before every commit the run also looks for a session waiting to write; if there is one, it undoes its own unfinished write and stops with exit 1, naming that session's pid, user, application and query. The run also refuses to start while another session has an unfinished write to `features`. It reads `features` through the connection that holds it, so a session waiting to `DROP` or `TRUNCATE` it cannot make the run hang.
- **Same extract.** At the start, `osm2pgsql_properties.current_timestamp` in the database must equal `data_updated` from Nominatim's `/status`. Nominatim takes that date from its own osm2pgsql import, so the two match only when both were imported from the same file and Nominatim has not been updated since. A database without `osm2pgsql_properties` (osm2pgsql older than 1.9, or a table made by hand) is refused.
- **Nominatim's import style.** At the start, the tool takes the administrative boundary relation with the lowest ID that has a name, a geometry and a `default_language` in `features`, and asks Nominatim's `/lookup` for it. If Nominatim gives no `default_language` for it, Nominatim was not imported with the `extratags` style, and the run stops. If Nominatim does not know that relation at all, the tool only prints a warning on stderr and goes on. If no boundary in `features` has a `default_language`, there is nothing to check.
- **Nothing changes during the run.** The data date is checked again before every checkpoint is saved, and before the checkpoint is deleted at the end, together with the identity of the `features` table, which a re-import or a restore changes. When either changed, the run stops and the checkpoint stays at its last position.
- **Nothing changes between resumes.** The checkpoint row also stores, in its `inputs` column, the data date, the identity of the `features` table, and the name and version of every installed package that can change the names written (this package and its transliteration libraries, recursively; not `pg`). A resume is refused when any of them differs, with a message naming each change. A row saved by an earlier version of the tool, which stored no inputs and no counts, is refused too.

Either put back what changed and rerun the same command to resume, or start over: delete the checkpoint row (`DELETE FROM osm_transliterator_checkpoint;`) and run again on a fresh import of `features`.

Side effects of these locks:

- On its two own connections the run turns off `idle_session_timeout`, `idle_in_transaction_session_timeout` and `transaction_timeout` (those the server has), so that a server-wide setting cannot end the run's locks while it waits for Nominatim.
- Every connection of the run waits at most 5 minutes for any lock; then the run stops with exit 3, so it never hangs on a lock.
- Autovacuum skips `features` while a run is going (it does not wait for locks), and catches up after the run. A manual `VACUUM` or `ANALYZE` of `features`, and an anti-wraparound autovacuum, wait for the run instead, and can make the run wait for them in turn: after 5 minutes of waiting for `features`, the run stops with exit 3, naming the sessions in its way.
- Between a stopped run and its resume nothing is held: other sessions can write to `features` then, and the resume reads it as it finds it (the checks above still catch a re-import).

What is still up to you:

- To regenerate names after changing inputs (a new extract, a new library version), start from a fresh import: names already written, the tool's own included, are never replaced (apart from the `name:sr` rule).

## What it writes

- **Scope.** Features with a `name` or any `name:*` key, and at least one of: `place`, `boundary=administrative`, `natural`, `highway`, `waterway` (or a `type=waterway` relation), `historic`, `leisure`, `man_made`, `aeroway`, `railway`. With `--include-poi`, also `amenity`, `shop`, `tourism`, `office`, `craft`, `healthcare`. No other feature is changed.
- **Source language.** Taken, in order, from: the nearest boundary's `default_language` (or the country's single official language when no boundary has one); a single `name:<lang>` tag equal to `name`; the letters of `name`; a fixed order of the feature's own language tags (the list under Supported languages); and last, a guess from the letters of a tag whose script does not fit its language. A feature where none of these finds anything gets no write at all (`no usable source`).
- **Copy-back.** The source language itself gets the source text as `name:<source>`, when it has no valid name of its own (for example when the source was the bare `name`). Not for `sr`, which has its own rule.
- **Other languages.** A missing language with a non-Latin script is transliterated from an existing tag in the same script when the feature has one (e.g. `name:uk` from `name:ru`), otherwise from the source. Latin-script languages always come from the source: most keep a Latin name unchanged, while `az`, `lt`, `lv`, `sq` and `sr` re-spell it by its pronunciation in the source language.
- **Serbian (`name:sr`).** The output is Latin script. A Cyrillic `name:sr` is converted to Latin, with the original kept in `name:sr-Cyrl`. Where a Latin `name:sr*` tag already exists, nothing is done. Otherwise `name:sr` is filled like the other Latin-script languages.
- **Never written**: `not:name*`, `old_name*`, any column of `features` other than `tags`, any table other than `features` and `osm_transliterator_checkpoint`, anything in Nominatim.

Without `--prefixed`, generated names look like human ones on later runs and may be used as sources. With `--prefixed`, they never are.

Full rules: [`docs/spec/`](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/README.md), sections 3 to 3.5.

## Supported languages

The 52 codes, in the fixed order used to pick a source from a feature's own tags:

```
fi, ka, tr, az, sr, hr, bs, mk, id, ms, sq, hy, es, it, cs, sk, lv, lt, et, ro, bg, kk, tg, hu, pl, sl, vi, ko, hi, mt, ca, pt, de, nl, uk, ru, el, sv, no, lb, is, bn, da, fr, en, th, ur, fa, ar, he, zh, ja
```

Transliteration is done by [`transliterate-any-to-any`](https://github.com/siffash/transliterate-any-to-any), always with an explicit source language and `spelling: 'established'`.

## Library API

The package exports one pure function, `planFeature`, which runs the per-feature algorithm with no database, network or threads. You supply the feature's boundary chain yourself, and do the transliteration and the writes yourself, with [`transliterate-any-to-any`](https://github.com/siffash/transliterate-any-to-any). Install both in your project:

```sh
npm install osm-transliterator transliterate-any-to-any
npm ls transliterate-any-to-any
```

`npm ls` must show a single version, with the copy under `osm-transliterator` marked `deduped`. If it lists two versions, install the one listed under `osm-transliterator` (`npm install transliterate-any-to-any@<that version>`): another version can give other results.

The example is an ES module with top-level `await` (for example a `.mts` file):

```ts
import { planFeature } from "osm-transliterator";
import { type Language, transliterate, validateLanguage } from "transliterate-any-to-any";

const feature = { osmType: "N" as const, osmId: 1, tags: { place: "town", name: "Saint-Jérôme" } };
const location = { chain: [{ id: "R61549", defaultLanguage: "fr" }], countryCode: "ca" };
const { fills, directWrites, noPrimarySource } = planFeature(feature, location, {
  prefixed: false,
});

const tags: Record<string, string> = { ...feature.tags };
for (const write of directWrites) {
  if (!write.guarded || !(write.key in tags)) tags[write.key] = write.value;
}
for (const fill of fills) {
  const from = fill.fromLanguage as Language;
  const to = fill.toLanguage as Language;
  if (fill.key in tags || !validateLanguage(from, fill.text)) continue;
  tags[fill.key] = await transliterate(fill.text, { from, to, spelling: "established" });
}
```

This gives `noPrimarySource === false`, `tags["name:fr"] === "Saint-Jérôme"`, `tags["name:ru"] === "Сен-Жером"`, `tags["name:sr"] === "Sen Žerom"`, and 52 `name:*` keys in all.

- `planFeature` does **not** check scope (What it writes): it plans names for any feature it is given. Pass only the features you want filled.
- `location.chain`: the administrative boundaries containing the feature, **nearest first**, the country last. `id` is the OSM type letter and ID, like `R61549`; `defaultLanguage` is the boundary's raw `default_language` tag, when it has one. `countryCode` is the lower-case ISO 3166-1 alpha-2 code, used when no boundary has a `default_language`. `{ chain: [] }` means "location unknown".
- `fills`: values to produce with `transliterate()`. They are **not yet** script-checked: drop any where `validateLanguage(fill.fromLanguage, fill.text)` is false, as above.
- `directWrites`: values to write as they are (copy-backs, Serbian values). Apply them **in the order given** (the `name:sr-Cyrl` backup comes before the `name:sr` overwrite). `guarded: true` means write only if the key is missing; `false` means overwrite. `countsFor` is the language the write counts towards, or `null`.
- `noPrimarySource: true` means the feature gets no writes.
- Types exported: `Feature`, `FeatureLocation`, `BoundaryChainItem`, `PipelineOptions`, `PipelineResult`, `Fill`, `DirectWrite`. `Fill.fromLanguage` and `Fill.toLanguage` are typed `string`; cast them to the library's `Language`, as above.

The database, Nominatim and worker-pool code is internal; the CLI is its only consumer.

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
WHERE NOT (f.tags @> (b.tags - 'name:sr'));
SELECT count(*) FROM tags_before b JOIN features f USING (osm_type, osm_id)
WHERE b.tags->>'name:sr' ~ '[\u0400-\u04FF]'
  AND f.tags->>'name:sr' IS DISTINCT FROM b.tags->>'name:sr'
  AND f.tags->>'name:sr-Cyrl' IS DISTINCT FROM b.tags->>'name:sr';
```

The first: every value is still there, except `name:sr`, the one key the tool may replace. The second: every Cyrillic `name:sr` that was replaced is kept in `name:sr-Cyrl`. Drop the snapshot afterwards with `DROP TABLE tags_before;`.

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
- `osm2pgsql` on `PATH`;
- `NOMINATIM_URL` pointing at a Nominatim built from a Quebec extract (the tests use Quebec places). Without it, two test files fail with `Set NOMINATIM_URL to the Task 10 Nominatim instance`.

Layout:

- `src/core/`: the pure algorithm.
- `src/adapter/`: PostgreSQL, Nominatim, the worker pool.
- `src/main.ts`, `src/cli.ts`: the CLI.
- `import/features.lua`: the osm2pgsql config.
- `test/`: fixtures and the test schema (`test/setup.sql`).
- `docs/spec/`: the specification.
- `docs/plan/`: the build plan.
