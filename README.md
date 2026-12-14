# osm-transliterator

A Node.js CLI and TypeScript library that fills in missing names on OpenStreetMap features, for 52 languages, by transliterating a name the feature already has. It works on your own local copy of OSM data in PostgreSQL.

Each generated name goes under its own key, `name:<lang>:x-translit`, next to the human `name:<lang>` tags. The `export` command then writes the names into a copy of your `.osm.pbf` file, also under the plain `name:<lang>` keys where the object has none, for tile builders and renderers.

Example: a town (`place=town`) in Quebec whose only name tag is `name=Saint-Jérôme` gets `name:fr:x-translit=Saint-Jérôme`, `name:de:x-translit=Saint-Jérôme`, `name:ru:x-translit=Сен-Жером`, `name:ka:x-translit=სენ-ჟერომ`, `name:ja:x-translit=サンジェローム`, `name:sr-Latn:x-translit=Sen Žerom`, and so on.

The steps: **Install → Setup → Run → Export.** Every detail left out here is in the [operations reference](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/09-operations.md) and the [Library API](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/10-library-api.md).

## Requirements

| Tool       | Minimum / tested                                   |
| ---------- | -------------------------------------------------- |
| Node.js    | `>=22.18`; tested with v24.14.0                    |
| PostgreSQL | tested with 19.0                                   |
| PostGIS    | tested with 3.7.0 (GEOS 3.15.1)                    |
| osm2pgsql  | flex output, 1.9 or later; tested with 2.3.1       |
| osmium     | only for `export`; osmium-tool, tested with 1.19.1 |

## Install

```sh
npm install -g osm-transliterator
osm-transliterator --help
```

If this fails with `EACCES`, don't use `sudo`. Install the package into a folder of its own instead, and run `npx osm-transliterator` from that folder.

Don't run the tool with `npx` without installing it first: that is fine for a quick try, but not for a real run.

[Install](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/09-operations.md#install) has the steps for a folder install, explains the `npx` limits, and shows how to build from source.

## Setup

You need a PostgreSQL table built from your `.pbf` extract, and a small table of country shapes beside it. The examples use the database `osm` and the file `region-latest.osm.pbf` (e.g. a [Geofabrik](https://download.geofabrik.de/) extract).

### 1. Create the database and enable PostGIS

PostGIS must be enabled **before** the import, by a superuser (PostGIS is not a trusted extension):

```sh
createdb osm
psql -d osm -c 'CREATE EXTENSION IF NOT EXISTS postgis;'
```

### 2. Import the features

```sh
osm2pgsql -O flex -S "$(npm root -g)/osm-transliterator/import/features.lua" --slim --drop -d osm region-latest.osm.pbf
```

Use this exact import config, which ships in the package; the tool depends on the table it builds (`features`). Keep the `osm2pgsql_properties` table osm2pgsql writes beside it. Other install locations and the table's layout are in [The import](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/09-operations.md#the-import-setup-step-2). Check it:

```sh
psql -d osm -c 'SELECT count(*) FROM features;'
```

The import creates a GiST index on `features.geom` for tile bounding-box queries. If you imported with an older config that omitted this index, add it once to the existing database:

```sh
psql -d osm -c 'CREATE INDEX CONCURRENTLY ON features USING gist (geom);'
```

### 3. Load the country grid

```sh
osm-transliterator load-country-grid --db-url postgresql://localhost/osm
```

This loads a simplified shape of every country (from Nominatim, ODbL) into `country_osm_grid`, so that features in a regional extract still get their country. Without network access, use `--wheel <file>`; see [The country grid](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/09-operations.md#the-country-grid-setup-step-3). Check it:

```sh
psql -d osm -c 'SELECT count(*) FROM country_osm_grid;'
```

## Run

```sh
osm-transliterator --db-url postgresql://localhost/osm
```

The database user must be able to read and update `features` and to create a table (the checkpoint table, `osm_transliterator_checkpoint`).

| Flag                    | Meaning                                                                                | Default  |
| ----------------------- | -------------------------------------------------------------------------------------- | -------- |
| `--db-url <connection>` | PostgreSQL connection string, best without the password (see Database password)        | required |
| `--include-poi`         | Also process `amenity`, `shop`, `tourism`, `office`, `craft`, `healthcare` features    | off      |
| `--target-langs <list>` | Only fill these languages, comma-separated base codes, e.g. `fr,de,bg`                 | all 52   |
| `--batch-size <n>`      | Features per batch: written together in one statement, position saved after each batch | 500      |
| `--concurrency <n>`     | Worker threads for transliteration; `1` means none. Each takes about 0.2 GB of memory  | 4        |
| `--help`                | Print usage and exit 0                                                                 |          |
| `--version`             | Print the version, and those of the packages a resume compares, and exit 0             |          |

The CLI reports progress every 30 seconds. During setup it names the current step, including when it is waiting for the `SHARE` lock on `features`.

| Exit code | Meaning                                                                                | What to do                                           |
| --------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 0         | Clean finish, `--help` or `--version`                                                  | Nothing                                              |
| 1         | A failure that a plain rerun would most likely hit again                               | Fix the cause, then rerun the same command to resume |
| 2         | Invalid flags, or flags that differ from the saved position. No names were written     | Correct the command                                  |
| 3         | The database refused or lost the connection, or `features` stayed locked for 5 minutes | Rerun the same command later; it resumes             |
| 130, 143  | Stopped by Ctrl+C (SIGINT) or SIGTERM: the position is saved and the summary printed   | Rerun the same command to resume                     |

**Stopping and resuming.** Stop at any moment (Ctrl+C, kill, crash): no data is lost. Rerun the same command, with the same `--include-poi` and `--target-langs`, to resume from the last saved position. To start over instead, `DELETE FROM osm_transliterator_checkpoint;`. Before writing, the tool checks that nothing else writes to `features` and that its inputs haven't changed since the run began; see [Stopping, resuming, restarting](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/09-operations.md#stopping-resuming-restarting).

**A second run is safe.** It never changes a value that is already there and never takes a generated name as a source; it only fills languages still missing. To regenerate names after changing inputs, start from a fresh import.

### Database password

A password in `--db-url` shows in the process list (`ps`) for every user of the machine, and stays in your shell history. Leave it out of the URL and put it in `~/.pgpass` instead, as `psql` reads it. With an editor, add a line `host:port:database:user:password`, such as `db.example.org:5432:osm:mapper:secret`, then:

```sh
chmod 600 ~/.pgpass
osm-transliterator --db-url postgresql://mapper@db.example.org/osm
```

`PGPASSWORD` works too; see [Database password](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/09-operations.md#database-password) for the order in which they are tried. The same holds for `export`.

## Export

Once a run has finished with exit 0, write the names into a copy of the `.osm.pbf` file that `features` was imported from:

```sh
osm-transliterator export --db-url postgresql://localhost/osm --input region-latest.osm.pbf --output region-named.osm.pbf
```

Give `region-named.osm.pbf` to your tile builder or renderer in place of the original: Planetiler, tilemaker, an OpenMapTiles build, or an osm2pgsql import with your own rendering style. A style that reads `name:<lang>` picks up the new names with no change. The export needs `osmium` on `PATH` (`brew install osmium-tool`, `apt install osmium-tool`), only reads the database, and never overwrites an existing file. It checks that `--input` is the file `features` was imported from.

Serving tiles straight from PostGIS needs no export: the names are in `features`. Exit codes, the summary and the checks are in [Export details](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/09-operations.md#export-details).

## What it writes

Only features with a `name` or any `name:*` key, and one of `place`, `boundary=administrative`, `natural`, `highway`, `waterway` (or a `type=waterway` relation), `historic`, `leisure`, `man_made`, `aeroway`, `railway` (plus the POI classes with `--include-poi`). Only `name:<lang>:x-translit` keys, and only where that key is missing and the language has no valid name of its own. Serbian output is Latin, under `name:sr-Latn:x-translit`: a Cyrillic `name:sr` is converted to it and kept as it is. Nothing else in the database changes. The full rules are in [What it writes](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/09-operations.md#what-it-writes) and the [spec](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/README.md), sections 3 to 3.5.

## Supported languages

The 52 codes, in the fixed order used to pick a source from a feature's own tags:

```
fi, ka, tr, az, sr, hr, bs, mk, id, ms, sq, hy, es, it, cs, sk, lv, lt, et, ro, bg, kk, tg, hu, pl, sl, vi, ko, hi, mt, ca, pt, de, nl, uk, ru, el, sv, no, lb, is, bn, da, fr, en, th, ur, fa, ar, he, zh, ja
```

Transliteration is done by [`transliterate-any-to-any`](https://github.com/siffash/transliterate-any-to-any), always with an explicit source language and `spelling: 'established'`.

## Library API

The package also works as a library: `createLocator` finds a feature's boundaries and country in a database set up as above, `transliterateFeatures` and `transliterateFeature` add the missing names to features' tags, and `planFeature` only works out which names are missing. See the [Library API](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/10-library-api.md).

## Further reading

The `docs/` folder is not in the npm package; these links go to the GitHub repository.

- [Operations reference](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/09-operations.md): install options, flag rules, summary and progress lines, the checks the tool makes and its locks, export details, notes for AI agents.
- [Library API](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/10-library-api.md).
- [Specification](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/README.md): the exact rules.

## Contributing and support

- Report a bug in [Issues](https://github.com/siffash/osm-transliterator/issues), ask questions in [Discussions](https://github.com/siffash/osm-transliterator/discussions).
- See [CONTRIBUTING.md](https://github.com/siffash/osm-transliterator/blob/main/.github/CONTRIBUTING.md) for how to contribute and [CODE_OF_CONDUCT.md](https://github.com/siffash/osm-transliterator/blob/main/.github/CODE_OF_CONDUCT.md) for the code of conduct.

## Citation

If you use this tool in research, please cite it using [CITATION.cff](https://github.com/siffash/osm-transliterator/blob/main/CITATION.cff) (GitHub's "Cite this repository" button).
