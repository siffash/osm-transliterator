# Task 11. `adapter/boundaries` (Section 7.1)

Spec: [3 Algorithm](../spec/03-algorithm.md), [6 Architecture](../spec/06-architecture.md), [7 Modules](../spec/07-modules.md), [7.1 Interfaces](../spec/07.1-interfaces.md)

- [ ] Before writing code, look at the boundaries of your Task 10 database by hand (`psql`): how many `boundary=administrative` rows there are per `osm_type` and `admin_level`, how many have a NULL `geom`, and which level-2 relations carry `ISO3166-1`. On a regional extract the country's relation has a NULL `geom` (osm2pgsql cannot build a shape cut by the extract's edge): that is why the country comes from `country_osm_grid` (Section 7.1, step 3).
- [ ] Implement Section 7.1 exactly, in `src/adapter/boundaries.ts`: "The boundary index" steps 1–3 and "Building the location" steps 1–4, with `createBoundaryLocator(client)` offering `prepare()` and `locate(points)`, and the pure `buildLocation(boundaries, gridCountry, countries)` exported for unit tests.
  - It takes an object with `query(text, values?)`; it never imports `pg` (the library uses it).
  - Its temporary tables are named `osm_transliterator_…`; each build drops them first (`DROP TABLE IF EXISTS pg_temp.…`).
  - The statement that subdivides computes nothing else per row: area, code and `default_language` come from step 1's table. A function in that statement's columns is evaluated again for every piece, which on Quebec turns seconds into many minutes.
  - One query per `locate` call, for the whole list of points (`unnest` of two `float8[]` with `WITH ORDINALITY`), its rows in the input order.
  - One of its own temporary tables missing, at the build or at `locate` (`42P01` naming an `osm_transliterator_…` table), becomes the "needs one connection" error of Section 7.1; a missing `features` stays the database's own error.
- [ ] `adapter/postgres`' `openLocator()` (Section 7, `adapter/postgres`): a connection of its own, the build on it, the build's errors as Section 7 says, and `close()`.
- [ ] Export it to library users as `createLocator` in `src/index.ts` (Section 7.1), with the types `LocatorOptions`, `LocatorClient` and `Locate`.
- [ ] Unit tests (`src/adapter/boundaries.test.ts`) for `buildLocation`:
  - [ ] The chain keeps the boundaries' order, with `defaultLanguage` only where there is one (a blank one kept).
  - [ ] The country code: the first boundary's code before the grid's; the grid's when no boundary has one.
  - [ ] The country item: added from the country table, for the code, when no boundary is at level 2, as a new object; not added when one is; `withoutCountry` when the code has no relation, or there is no code.
  - [ ] The locate query asks the grid's copy only when there is one; the subdividing statement has no function but `ST_Subdivide` in its columns.
- [ ] Integration tests (`src/adapter/boundaries.integration.test.ts`, a throwaway database from `test/setup.sql`, boundaries inserted as WKT, `country_osm_grid` created by the test):
  - [ ] The chain: every containing boundary, highest level first; equal levels by area, then ID; levels compared as trimmed numbers, decimals included; no `admin_level`, a blank one, or one that is not a number → left out.
  - [ ] Closed ways and multipolygons count; a line, a point, a NULL `geom` and `boundary=disputed` don't.
  - [ ] An invalid shape (a bowtie) is left out and listed by `prepare()`; the valid ones around it still work.
  - [ ] A point on a shared edge is in both boundaries; a boundary much larger than one piece (a 2000-vertex circle) is found once, inside, near its edge, and not outside.
  - [ ] `default_language` exactly as stored; several points in their order; an empty list → `[]`.
  - [ ] The dateline (Section 7.1, "The boundary index"), for boundaries and grid cells alike: an unsplit dateline country is found on both sides and ordered by its own area; holes, distant islands and boundaries already split at ±180° are kept; a wide boundary through Greenwich is not unwrapped; an edge stays exact after unwrapping, and the next OSM coordinate outside it is not included; a sloping edge is found at its native longitude; a western polygon whose first vertex is written at +180 is found; −180 and +180 give the same boundaries and cells; an unsplit cell matches only near the dateline; short rings in a dateline boundary are reported as invalid while the valid neighbours are still found.
  - [ ] The index is a picture: a boundary inserted after the build is not seen; a new locator on the same connection builds again.
  - [ ] The country: a containing level-2 boundary is in the chain and gives its code (`ISO3166-1:alpha2` before `ISO3166-1`, blank skipped, trimmed, lower-cased; three letters or none → no code); of two, the smaller's.
  - [ ] The grid: the covering cell of the smallest `area`; codes trimmed and lower-cased; a point just outside every cell gets none; a containing country boundary's code comes first; cells without a geometry or a two-letter code are skipped.
  - [ ] The country item: the relation for the grid's code, with a NULL `geom`, for `ca`, `CA` and `Ca`; through `ISO3166-1` alone; `default_language` missing or blank as stored; the lower ID of two; never another country's relation, a way, a node, `admin_level=4` or `boundary=disputed`; not added when the chain has a level-2 boundary; `withoutCountry` without a code. A relation tagged `admin_level= 2.0 ` counts, as it does in the chain.
  - [ ] A locator whose queries go to two connections of a pool fails with the "needs one connection" error, whether the build's own statements or the `locate` query land on another connection; a missing `features` gives the database's own error (`42P01`); a failed build is built again by the next call.
  - [ ] `createLocator`: a point's location with the country item from the grid, `{ chain: [] }` outside everything, and that location fed to `transliterateFeature`.
- [ ] By hand, on the Task 10 database: locate Saint-Jérôme (45.7804, -74.0036) and Montreal; note the chains for the README (Task 18). Compare a few hundred random features with the boundaries you expect (a municipality, its regional county, the region, Quebec, Canada); near the borders with Ontario and the United States, check on a map that the point really lies where the chain says.
