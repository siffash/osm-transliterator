# 7. Module Breakdown

What each module owns. The algorithms are in Section 3; the shapes passed between modules are in Section 7.1.

- **`core/normalize`**: `normalizeText` and `normalizeForComparison` (Section 6). Pure, with no other dependencies. Used by `core/name-variants`, `core/language-resolver`, `core/gap-analyzer` (Section 3.4 step 3's values and check) and `core/transliteration-engine`.
- **`core/boundary-index`**: a small pure function. It walks the chain and returns the first `defaultLanguage` that is not blank, as raw tag text: not split, trimmed, lower-cased or stripped. It has no cache of its own (`adapter/nominatim` caches the lookups). It is called once per feature (by `planFeature`), and its result goes to both `core/language-resolver` (Tier 1) and `core/gap-analyzer` (Section 3.4 step 2); neither of those calls it itself.
- **`core/country-languages`**: the country table (Section 3.2), plus a lookup that returns nothing for a missing or unknown code. Plain data, built once from CLDR (plan Task 5), never fetched at run time. Used only by `core/language-resolver`.
- **`core/name-variants`**: `resolveLanguageVariant` (Section 3.1), `findSerbianVariant` (Section 3.4), the tie-break they share, and the script tests (Section 3.4, "Script tests").
- **`core/language-resolver`**: Section 3.2 in full, all five tiers. It takes the feature, `core/boundary-index`'s result and the feature's `countryCode`, and uses `core/country-languages`, `core/name-variants` and the library's `detectLanguage` (its errors caught). It returns `{ language, text }`, or nothing for a whole-feature skip. It is pure and keeps no counter; the caller counts. It also exports, for `core/gap-analyzer`, the code that Tier 1 and Section 3.4 step 2 share: the region clean-up (`L`, the cleaned list, the single-language test) and the test for taking the bare `name` as Serbian.
- **`core/gap-analyzer`**: works out everything that should be written for one feature and returns it as plain data, fills and direct writes. It queues nothing. Its five jobs:
  1. the targets the feature is missing (Section 3.3), using `core/name-variants` to see what is present;
  2. the `name:sr` decision (Section 3.4), kept outside that per-language loop. For step 2's region check it takes the region's raw `default_language` (it never calls `core/boundary-index` itself), cleans it up and decides whether to pass `name` with the code `core/language-resolver` exports for this, never with a copy of the rule, and without relying on `core/language-resolver`'s return value;
  3. the copy-back write (Section 3.2), as a guarded direct write, only when the source language is missing (a `name:<lang>:x-translit` marker counts as present), whichever tier found the source;
  4. the per-script source map (Section 3.5), used for every fill except Section 3.4 step 4's `sr` fill, which always uses the primary source;
  5. every final tag key (including the `--prefixed` variants and Serbian's special keys), and each direct write's `countsFor`.
- **`core/transliteration-engine`**: all the stateful parts of Section 3.3, applied to `planFeature`'s results: `normalizeText` on each fill's text; the `validateLanguage` check, once per fill when it is handed in (never at flush time), each failure counted; the buckets (the step-4 `(…, 'sr')` bucket included) and the direct-write queue; the two size-based flush triggers (the every-`--batch-size`-features flush is `cli`'s call to flush everything); result checks, the one-text-at-a-time retry of a failed batch, transliteration-error skips and their reports, empty-result drops; grouping by key and guard flag; write order; strictly sequential `write` calls. No database or worker code: `transliterate`, `write` and `warn` are injected (Section 7.1). It exports `TransliteratorUnavailableError`, the error an injected `transliterate` rejects with when it can no longer work at all (Section 7.1). It credits each `write`'s row count to its language and reports the totals and skip counts (validation; empty result; transliteration error, per language pair).
- **`adapter/postgres`**:
  - **Read**: the in-scope features (Section 4), in Section 3's order, in pages, resumable from a saved position. Each row carries a point for Nominatim (a point feature's own point, a point on a line, or a point inside a shape). `geom` is already in 4326. The point is computed inline in the query as:
    ```sql
    CASE WHEN ST_IsValid(geom) THEN
      CASE
        WHEN ST_XMax(geom) - ST_XMin(geom) <= 180 THEN ST_PointOnSurface(geom)
        WHEN ST_XMax(ST_ShiftLongitude(geom)) - ST_XMin(ST_ShiftLongitude(geom)) <= 180
             AND ST_IsValid(ST_ShiftLongitude(geom))
          THEN ST_WrapX(ST_PointOnSurface(ST_ShiftLongitude(geom)), 180, -360)
        ELSE ST_PointOnSurface(geom)
      END
    END
    ```
    - The `ST_IsValid` guard is needed because `ST_PointOnSurface` can raise an error on a broken shape instead of returning NULL. A NULL `geom`, a NULL point or a broken shape must never fail the read or drop the feature: the row is returned with `lat` and `lon` null.
    - **The antimeridian.** PostGIS treats 4326 coordinates as a plane, so a polygon mapped across ±180° without a split is read the long way round the world, and its plain point can land on the other side of it. So for a shape wider than 180° of longitude, the point is computed on `ST_ShiftLongitude(geom)` instead, where such a shape is continuous, and `ST_WrapX(…, 180, -360)` moves the point back into −180..180.
    - The shifted shape is used only when it is at most 180° wide and valid. Otherwise the plain point stays (a shape split correctly at ±180° is invalid once shifted, and already gets a plain point on itself).
  - **Paging**: keyset pagination. Each page is its own short query, `WHERE (osm_type, osm_id) > ($1, $2) … ORDER BY osm_type, osm_id LIMIT …`. Never use a server-side cursor: it would keep one transaction open for the whole run. `$1` is left untyped or cast to `char(1)`, never to `text`: with a `text` cast the `(osm_type, osm_id)` index can't be used to jump to the position, so every page would start again from the table's first row (plan Task 12 tests this).
  - **`write(batch)`** (Section 7.1): the Section 3.3 statement, one tag key per call, guarded unless `guarded` is `false` (only Section 3.4 step 3's plain `name:sr` write). It returns the number of rows the statement actually changed, and rejects a batch that lists the same feature twice. If the database rejects the statement, it rethrows the error with the tag key and the number of entries put in front of the message. It writes exactly the key it is given; it has no `--prefixed` logic.
  - **`findCountryBoundary(countryCode)`** (Section 7.1 step 5): the country's boundary relation in `features`, found from its tags alone. It is one short query:
    ```sql
    SELECT osm_id, tags->>'default_language' AS default_language
    FROM features
    WHERE osm_type = 'R'
      AND tags->>'boundary' = 'administrative'
      AND btrim(tags->>'admin_level') = '2'
      AND (upper(btrim(tags->>'ISO3166-1:alpha2')) = $1 OR upper(btrim(tags->>'ISO3166-1')) = $1)
    ORDER BY osm_id
    LIMIT 1;
    ```
    The function trims and upper-cases the code it is given and sends the result as `$1`. It returns nothing when no row matches; otherwise `{ id: 'R' + osm_id, defaultLanguage? }`, where `defaultLanguage` is the raw tag text, left out when the tag is missing. When several rows match, the lowest ID wins. The row's `geom` does not matter: a NULL `geom` is still found. `adapter/nominatim` calls it at most once per country code per run (Section 7.1 step 5).
  - **Checkpoint table** `osm_transliterator_checkpoint`: create, read (saved position and flags), overwrite, delete (Section 3). Its exact definition is in the plan (Task 13), and the database itself enforces that it never holds more than one row. This table is the only object the tool ever creates in the database. Apart from the index that comes with its primary key, the tool creates no indexes, functions, views or temporary tables.
  - IDs read from `bigint` columns (features and checkpoint) are returned as numbers (Section 7.1).
  - It offers `close()` for its connection pool; `cli` calls it when the run ends, whether it finished or failed.
- **`adapter/nominatim`**: builds each feature's `{ chain, countryCode? }` exactly as in Section 7.1 (`/reverse` at `zoom=15&layer=address`, `/details`, the country step, `/lookup`). For the country step it is handed a `findCountryBoundary` function when it is created (`cli` passes `adapter/postgres`'s). It owns its caches (`place_id` → `/details` data; boundary `id` → `default_language`; `country_code` → country boundary or "none", both outcomes). Only step 1's `/reverse` runs for every feature; every other call is cached. It offers its counts (ignored entries per `admin_level`; "country") to `cli`. Never called for a feature without coordinates (`cli` skips the call). It retries a request that may pass on its own, and reports each retry through a `warn` function it is handed (Section 7.1, "Retries").
- **`adapter/transliteration-pool`** (with its worker file, `adapter/transliteration-worker`): used only when `--concurrency` is above 1.
  - Runs `transliterate()` calls on a pool of that many worker threads, and exposes a function with the same signature as the library's `transliterate`, which `cli` hands to the engine in its place (Section 7.1).
  - Takes an optional `workerPath`. By default it uses the built worker file, `transliteration-worker.mjs`, next to the file that is running (in the built `dist/` folder; Section 6's named tsdown entries put it there). Tests run the pool from `src/`, so they pass the path of the built file explicitly (plan Task 17).
  - Offers `close()` to shut the workers down; `cli` calls it when the run ends, whether it finished or failed.
  - Tells a failing text from a failing worker. An error the library throws inside a worker is caught there and passed on as an ordinary error with the library's message, as the library's own `transliterate` would throw it; the worker goes on working. A worker that fails itself (it crashes, exits, or cannot be started, e.g. because its file is missing) makes the function reject the calls that worker was running, and every later call, with a `TransliteratorUnavailableError` (exported by `core/transliteration-engine`) that says a worker failed and carries what Node reported (the worker's error, or its exit code). The pool never replaces a failed worker: the run stops (Section 3, "Failures"), and a restart starts a new pool.
  - Workers only compute: they never open a database connection or touch a queue. The module stays outside `core/`, which knows nothing about worker threads.
- **`cli`**: two files, so that tests can import the code without starting the program.
  - `src/cli.ts` is only the entry file, the one `package.json`'s `bin` points to once built. Its whole content: the `#!/usr/bin/env node` line, an import of `main` from `./main`, and a call to `main()`.
  - `src/main.ts` exports `run`, `main`, the flag parser and `formatSummary`, and does nothing when imported. Tests import this file, never the entry file.
  - Flag parsing uses `util.parseArgs`, including the `--target-langs` normalization (Section 5).
  - `main()` only parses the arguments, builds the real `deps`, calls `run`, prints the summary or the error, closes the database pool and any worker pool it created (whether `run` finished or failed), and sets the exit code.
  - `run(options, deps)`: everything the run talks to (the Nominatim adapter, the Postgres adapter, the source of the `transliterate` function, and the `warn` function, which prints a line on stderr) arrives in `deps`, so tests can replace it. `run`:
    - makes sure the checkpoint table exists before reading it, and compares this run's flags with a saved checkpoint's (Section 3), without implementing the table's SQL itself;
    - creates the engine with the real `write`, the right `transliterate` (the library's own at `--concurrency` 1, a pool-backed one above 1) and `warn`;
    - for each feature: skips the Nominatim call when the feature has no coordinates (using `{ chain: [] }`), calls `planFeature`, counts whole-feature skips, and hands the result to the engine;
    - puts the feature's type letter and ID in front of the message of any error that the Nominatim call or `planFeature` throws for it. Errors that come out of the engine (a failed database write, a failed worker pool) are left as they are: they already say what failed, and they can concern many features;
    - decides when to flush and checkpoint: every `--batch-size` features and once at the end, each time one full flush of every bucket and the direct-write queue, completed before the checkpoint is saved. After a clean finish it deletes the checkpoint;
    - produces the summary (Section 5) from the engine's totals and skip counts, the loop's whole-feature-skip count, and the Nominatim adapter's counts of ignored boundary entries and of features without a country boundary.
  - On any failure: the error goes to stderr, the checkpoint row stays as the last successful flush left it, and the exit code is 1, 2 or 3 (Section 5). Flag errors are thrown as a `UsageError` (2); `exitCodeFor` walks the error's cause chain (and an `AggregateError`'s errors) to tell 2 and 3 from 1. For 3, a second line on stderr says to rerun the same command later, which continues from the last saved position, if there is one.
  - It hands the Nominatim adapter the same `warn` as the engine, for its retry reports (Section 7.1).

Everything under `core/` works on plain `{ osmType, osmId, tags }` objects, never needs coordinates (the read query's `lat`/`lon` only decide whether and where to call `adapter/nominatim`), and knows nothing about worker threads or SQL. Only `adapter/postgres` and `adapter/nominatim` talk to external services.
