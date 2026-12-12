# Task 12. `adapter/postgres` — read side (Sections 3, 4, 7)

Spec: [3 Algorithm](../spec/03-algorithm.md), [4 Feature scope](../spec/04-feature-scope.md), [7 Modules](../spec/07-modules.md), [7.1 Interfaces](../spec/07.1-interfaces.md)

- [ ] The in-scope query (Section 4):
  - "Named" = a plain `name` key, or any key starting with `name:`: a plain key-prefix test, e.g. `EXISTS (SELECT 1 FROM jsonb_object_keys(tags) AS k WHERE k LIKE 'name:%')`.
  - The POI carve-out: `amenity`, `shop`, `tourism`, `office`, `craft`, `healthcare` only with `--include-poi`; a feature that also matches a default class is included regardless.
  - Two entries of Section 4's list are not a plain "this key is present" test: `boundary=administrative` needs that exact value, and relations tagged `type=waterway` are in scope even without a `waterway=*` tag.
- [ ] Each row's point (Section 7, `adapter/postgres`, "Read"): polygons and multipolygons wider than 180° get the boundary index's unwrapped geometry (`locatorGeometry`, Section 7.1), a wider line its `ST_ShiftLongitude` when that is valid and at most 180° wide, then `ST_PointOnSurface` of a valid result, with 360° taken off a longitude above 180°. Each page is read first with the wide shapes deferred, and read again with the full calculation only when it holds one. `geom` is stored in 4326 (Task 9), so `lat`/`lon` come from that point, with no `ST_Transform`.
  - Return `osmType`, `osmId`, `tags`, `lat` and `lon` per row. `osmId` is a JavaScript `number` (`pg` returns `bigint` as a string, so convert); `lat`/`lon` are numbers or null (Section 7.1).
  - `lat` and `lon` can be null (a NULL `geom`, a NULL point, or a broken shape), and that must never fail the read or drop the feature (Section 7). The NULL-`geom` and broken-shape tests below prove this.
  - Create no SQL function, view or index for this: the tool creates nothing lasting in the database except the checkpoint table and its primary-key index (Section 7; the boundary index of Task 11 is temporary).
  - `ST_IsValid` prints a NOTICE for each broken shape; that is harmless.
- [ ] Read in one fixed order (type, then ID; Section 3) and in pages. Use keyset pagination: each page is its own short query, `WHERE (osm_type, osm_id) > ($1, $2) AND <scope> ORDER BY osm_type, osm_id LIMIT <page size>`, where `($1, $2)` is the last row of the previous page, or the saved checkpoint position (resuming means starting right after it).
  - Don't use a server-side cursor (Section 7).
  - Leave `$1` untyped (node-postgres sends it that way by default) or cast it to `char(1)`, never to `text` (Section 7). The `EXPLAIN` test below catches this.
- [ ] Create the `pg` connection pool from `--db-url` (this module owns it; Task 13's write side uses the same pool) and offer a `close()` that ends it. `main` calls it when the run ends (Task 15).
- [ ] Connect through `connectionConfig(dbUrl)` (Section 5, `--db-url`), the pool and every session of the run alike. Unit tests: the connection string's fields come out as `pg` reads them, its password included; with no password there and `PGPASSWORD` set, no lookup is added; otherwise the lookup returns the matching line of the password file (`PGPASSFILE` pointing at a temporary file with mode 0600), and rejects with the message naming `PGPASSWORD` and `~/.pgpass` when no line matches, when there is no file, or when `PGPASSWORD` is set to an empty string (the file is then not read). A NUL character (`%00`) in any field of the connection string, the password included, throws `NUL_IN_CONNECTION_MESSAGE`. `installed-packages` leaves out `pg-connection-string` and `pgpass`.
- [ ] Tests (the integration ones run against a throwaway database set up from `test/setup.sql`, with rows inserted directly by SQL):
  - [ ] Only in-scope classes are returned; POI-only classes only with `--include-poi`.
  - [ ] A feature matching a default class and a POI class (e.g. `historic=monument` + `tourism=attraction`) is returned even without `--include-poi`.
  - [ ] A feature with only `name:<lang>` tags (no plain `name`) is "named" and returned.
  - [ ] A feature whose only name-like tag is `name:etymology` is "named" and returned (a plain key-prefix test).
  - [ ] A named relation tagged `type=waterway`, with no `waterway=*` tag, is returned; a relation of another `type` with none of Section 4's classes is not.
  - [ ] `boundary=administrative` is a value test: a named feature whose only class tag is `boundary=administrative` is returned; one whose only class tag is another `boundary` value (e.g. `boundary=national_park`) is not.
  - [ ] Rows come back sorted by type, then ID.
  - [ ] `osmId` comes back as a number, not a string; `lat`/`lon` as numbers or null.
  - [ ] Given a checkpoint position, the query resumes right after it, not from the start.
  - [ ] In a throwaway database of its own (so the extra rows can't affect the other tests), fill `features` with about 10,000 rows (`INSERT … SELECT … FROM generate_series(1, 10000)`), run `ANALYZE features`, and run `EXPLAIN (FORMAT JSON)` on the page query with a position, with the parameters sent exactly as the adapter sends them. The scan of `features` must be an Index Scan whose `Index Cond` holds the position comparison (`ROW(osm_type, osm_id) > ROW(…)`); with `$1::text` it has no `Index Cond` at all. Use a table this size: on a tiny one, the planner's choice doesn't reliably show the problem.
  - [ ] A shape's returned `lat`/`lon` lies on or inside its geometry; a point feature's matches its own coordinates; a line feature's (road or river) lies on the line.
  - [ ] A feature with a NULL `geom` (inserted directly) is returned, not dropped, with `lat` and `lon` both null.
  - [ ] One deliberately broken shape (invalid but not NULL), e.g. a self-intersecting "bowtie" `ST_GeomFromText('POLYGON((0 0, 2 2, 2 0, 0 2, 0 0))', 4326)` → the read query completes without error, the broken feature comes back with null `lat`/`lon`, and the other rows of the same page are unaffected.
  - [ ] The antimeridian (Section 7, `adapter/postgres`):
    - A valid polygon that crosses ±180° unsplit, `ST_GeomFromText('POLYGON((179 -16, -179 -16, -179 -18, 179 -18, 179 -16))', 4326)` → `lat` between -18 and -16, and `abs(lon)` at least 179 and at most 180. First assert that the plain `ST_PointOnSurface` of this polygon lies far away (`abs(lon)` below 179, e.g. `0 -17`).
    - The same rectangle split correctly at ±180° into a two-part multipolygon, `MULTIPOLYGON(((179 -16, 180 -16, 180 -18, 179 -18, 179 -16)), ((-180 -16, -179 -16, -179 -18, -180 -18, -180 -16)))` → the same bounds.
    - A polygon across 0° longitude (e.g. 1°W to 1°E) → the same point as the plain `ST_PointOnSurface`.
    - A country of islands at the dateline and at Greenwich, and a polygon whose hole crosses the dateline → the read's point is located in that country by `openLocator`.
