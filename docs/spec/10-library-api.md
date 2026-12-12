# 10. Library API

The package also works as a library, with no worker threads. It does for your features what a run does:

- `createLocator({ client })` finds where a feature is: its boundary chain and country code, read from a database set up as in the [README](../../README.md#setup), as a run reads them. It is the only part that needs a database.
- `transliterateFeatures(list, options?)` works out which names are missing, transliterates them, and gives back each feature's tags with the new names added. `transliterateFeature(feature, location, options?)` does the same for one feature.
- `planFeature(feature, location, options?)` only works out which names are missing, with no database and no transliteration, for code that transliterates or writes the names itself.

Section 7.1 has the exact interfaces.

For the first example, install the library, the PostgreSQL client for Node.js, and the client's TypeScript declarations.

```sh
npm install osm-transliterator pg
npm install --save-dev @types/pg
```

The examples are ES modules with top-level `await` (for example `.mts` files).

```ts
import pg from "pg";
import { createLocator, transliterateFeature } from "osm-transliterator";

const client = new pg.Client({ connectionString: "postgresql://localhost/osm" });
await client.connect();
const locate = createLocator({ client });
const feature = { osmType: "N" as const, osmId: 1, tags: { place: "town", name: "Saint-Jérôme" } };
const location = await locate(45.7804, -74.0036);
const { tags, added, noPrimarySource } = await transliterateFeature(feature, location);
await client.end();
```

With a Quebec database set up as in the README, `location` is `{ chain: [{ id: "R7698652" }, { id: "R7698648" }, { id: "R8098885" }, { id: "R61549", defaultLanguage: "fr" }, { id: "R1428125", defaultLanguage: "en" }], countryCode: "ca" }`: the town, its regional county, its region, Quebec and Canada. Quebec's `default_language=fr` makes `name` French. Then `noPrimarySource === false`, `added` holds 52 `:x-translit` keys, among them `"name:fr:x-translit": "Saint-Jérôme"`, `"name:ru:x-translit": "Сен-Жером"` and `"name:sr-Latn:x-translit": "Sen Žerom"`, and `tags` is the feature's own tags plus `added`.

To fill many features, locate them, then pass them to `transliterateFeatures` a few hundred at a time (`myFeatures` stands for your own list of features with their coordinates):

```ts
const located = [];
for (const { feature, lat, lon } of myFeatures) {
  located.push({ feature, location: await locate(lat, lon) });
}
const { features, skipped, warnings } = await transliterateFeatures(located);
```

`features[i]` belongs to `located[i]`. One call asks for each language pair once, for every feature in the list, so a list of 500 is about 7 times as fast as 500 calls of `transliterateFeature` (about 380 against 55 features a second on a laptop, one thread). A feature without coordinates gets `{ chain: [] }` as its location. A point inside an area feature, such as PostGIS's `ST_PointOnSurface`, serves as its coordinates.

`planFeature`, `transliterateFeature` and `transliterateFeatures` do **not** check scope (Section 4, and [What it writes](09-operations.md#what-it-writes)): they handle any feature they are given. Pass only the features you want filled.

## `createLocator(options)`

It returns `locate(lat, lon)`, which resolves to the feature's location, `{ chain, countryCode? }` (below).

- `client` (required): one open connection to a database set up as in the README, such as a `pg.Client`. Any object whose `query(text, values)` resolves to `{ rows }` on a single session works; the package itself does not depend on `pg`.

The first `locate` builds the boundary index, as a run does at its start ([Checks the tool makes](09-operations.md#checks-the-tool-makes)): it copies the administrative boundaries of `features` and the `country_osm_grid` table into temporary tables of that connection, with an index, leaving out the boundaries whose shape is invalid, and takes about 10 seconds on Quebec. Every later call is one quick query (about a millisecond). So:

- Make one locator per connection and reuse it. A second locator on the same connection builds the index again.
- Give it one connection, not a `pg.Pool`: temporary tables are seen only by the connection that made them. When a pool hands the queries to different connections, the call fails with an error that says so.
- The index is what the tables held when it was built; later changes to `features` don't reach it. Make a new locator to see them.
- Calls may overlap; the connection answers them one at a time.

A point outside every boundary and every country gives `{ chain: [] }`. Coordinates that are not finite numbers reject with a `RangeError`; a failed query rejects with the database's error.

## `transliterateFeatures(list, options?)` and `transliterateFeature(feature, location, options?)`

`transliterateFeatures` takes a list of `{ feature, location }` and resolves to `{ features, skipped, warnings }`:

- `features`: one item per list item, in the same order, each with:
  - `tags`: the feature's tags with the new ones added. It never replaces a tag the feature has, and it never changes `feature`.
  - `added`: only the new tags. Every key is a `:x-translit` key.
  - `noPrimarySource`: `true` when the feature has no usable source name. Nothing is added then.
- `skipped`: `{ validation, emptyResult, transliterationError }`, the names left out over the whole list, counted as a run's summary counts them ([Summary](09-operations.md#summary)).
- `warnings`: the lines a run would print on stderr for a failed transliteration.

`transliterateFeature` resolves to one feature's `{ tags, added, noPrimarySource, skipped, warnings }`.

A name whose transliteration fails is skipped and counted, never a rejection; the other names are still added. A list with the same feature twice (same type and ID) rejects with a `RangeError` before anything is transliterated. Both transliterate with the copy of `transliterate-any-to-any` that `osm-transliterator` installs, as a run does.

## `options`

`planFeature`, `transliterateFeature` and `transliterateFeatures` take the same `options`, `{ targetLangs?: readonly Language[] }`, which does what `--target-langs` does:

- Left out: all 52 languages.
- Given: only these languages are planned and written, the copy-back of the feature's source language included. `sr` means `name:sr-Latn:x-translit`. Order and repeats don't matter. `[]` plans nothing.
- The codes are the lower-case ones under [Supported languages](../../README.md#supported-languages) in the README, also exported as `SUPPORTED_LANGUAGES`. TypeScript rejects other codes through the `Language` type; at run time, any other code, upper case included, throws a `RangeError` that names it, and a `targetLangs` that is not an array (such as `"fr,de"`) throws a `TypeError`.

## The location

`{ chain, countryCode? }`, which `locate` builds. To build one yourself:

- `chain`: the administrative boundaries containing the feature, **nearest first** (the highest `admin_level` first), the country last. `id` is the OSM type letter and ID, like `R61549`; `defaultLanguage` is the boundary's raw `default_language` tag, when it has one.
- `countryCode`: the lower-case ISO 3166-1 alpha-2 code of the feature's country, used when no boundary has a `default_language`.
- `{ chain: [] }` means "location unknown": the feature's own tags decide alone.

## `planFeature(feature, location, options?)`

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

## Exports

- Functions: `createLocator`, `transliterateFeatures`, `transliterateFeature`, `planFeature`.
- Values: `SUPPORTED_LANGUAGES` (the 52 codes, in the order of [Supported languages](../../README.md#supported-languages)).
- Types: `Feature`, `OsmType`, `FeatureLocation`, `BoundaryChainItem`, `PipelineOptions`, `Language`, `LocatedFeature`, `FeaturesTransliteration`, `FeatureNames`, `FeatureTransliteration`, `SkippedNames`, `PipelineResult`, `Fill`, `DirectWrite`, `LocatorOptions`, `LocatorClient`, `Locate`.

The database, export and worker-pool code is internal; the CLI is its only consumer.
