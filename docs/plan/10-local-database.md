# Task 10. Set up a real local database

Spec: [3 Algorithm](../spec/03-algorithm.md), [6 Architecture](../spec/06-architecture.md)

- [ ] Download one extract, Geofabrik's `quebec-latest.osm.pbf`.
- [ ] Create the database (`createdb <your-db-name>`) and enable PostGIS in it (`CREATE EXTENSION IF NOT EXISTS postgis;`) _before_ importing. This needs the same rights as in Task 9 (a superuser, or skip the statement if `template1` already has PostGIS).
- [ ] Import: `osm2pgsql -O flex -S import/features.lua --slim --drop -d <your-db-name> quebec-latest.osm.pbf`. This produces the single `features` table, with only its id index.
  - `--slim` keeps osm2pgsql's working data in temporary database tables instead of RAM. `--cache <MB>` sets its node cache: a bit more than the `.pbf` file's size, or about 75% of RAM if that is smaller.
  - `--drop` deletes the temporary tables when the import ends (the tool never applies change files).
- [ ] For every later import into the same database (a fresh extract, a changed `import/features.lua`): first delete the checkpoint with `DROP TABLE IF EXISTS osm_transliterator_checkpoint;` (the tool recreates the table when it needs it; Section 3).
- [ ] Load Nominatim's country grid into the same database (Section 6): `osm-transliterator load-country-grid --db-url postgresql://localhost/<your-db-name>` (built from source: `node dist/cli.mjs load-country-grid …`). Before that command existed this was `python3 -m pip download --no-deps nominatim-db==5.3.3`, then `unzip -p nominatim_db-5.3.3-py3-none-any.whl nominatim_db/resources/country_osm_grid.sql.gz | gunzip | psql -d <your-db-name>`; both give the same rows. Check that `country_osm_grid` has 11,811 rows. Don't drop or reload it while a run of the tool is unfinished, resumes included (Section 3, "Frozen inputs").
- [ ] Confirm that Montreal and its containing boundaries are present as rows in `features`, Quebec's relation with a polygon and `default_language=fr`, and Canada's relation (`R1428125`) with `ISO3166-1:alpha2=CA` (its `geom` NULL on this extract).
- [ ] Record the exact versions in a new file, `docs/tested-with.md` (Section 6), one line per tool:
  - Node.js: `node --version`;
  - `osm2pgsql --version`;
  - PostgreSQL: `psql -d <your-db-name> -c 'select version();'`;
  - PostGIS and GEOS: `psql -d <your-db-name> -c 'select postgis_full_version();'`;
  - the country grid: the `nominatim-db` version it came from, and the data date in the file's header (`-- Simplified OSM country grid (data as of …)`).
    Update the file whenever one of them changes.
- [ ] Schema smoke test (an integration test, since it needs `osm2pgsql`):
  - Save a tiny `.osm` file as `test/fixtures/tiny.osm`: a few tagged objects (a node, a way, a small relation).
  - Import it with `import/features.lua` into one throwaway database (with PostGIS enabled first), using the real import's options: `osm2pgsql -O flex -S import/features.lua --slim --drop -d <throwaway-db> test/fixtures/tiny.osm`.
  - Run `test/setup.sql` in a second throwaway database.
  - Compare the two `features` tables: columns, types and nullability (`information_schema.columns`); the geometry column's type and SRID (`geometry_columns`); and all indexes (`pg_indexes`; compare the indexed columns and the index method, not the generated name). Each table must have exactly one index, the `(osm_type, osm_id)` one.
  - The test fails on any difference. An index difference means the Lua config is what to fix (it must give exactly the one id index). For any other difference, fix `test/setup.sql` to match what `osm2pgsql` really builds. Also assert that `features` has no trigger left (`information_schema.triggers`); that proves nothing about lost rows, which only the "No row may be lost" check below catches.
  - Only named objects and administrative boundaries are imported (Task 9). Also put into `tiny.osm` an unnamed `amenity=bench` node, a node with only `name:en` (no `name`), an unnamed closed `boundary=administrative` way and an unnamed closed `building=yes` way. Assert the exact list of imported `osm_type`/`osm_id`: the bench and the building are missing, the `name:en` node and the unnamed boundary are there, and so is every other named object.
  - Closed ways become polygons only when they are areas (Section 6; Task 9's `is_area`). Put into `tiny.osm`:
    - a named, closed, square `railway=rail` way with `area=no`;
    - the same without `area`;
    - a named, closed `highway=pedestrian` way with `area=yes` (a pedestrian square);
    - a named, closed `natural=water` way with no `area`;
    - a named, closed `boundary=administrative` way with no `area`.
      Assert `GeometryType(geom)`: `LINESTRING` for both railways, `POLYGON` for the square, the lake and the boundary. For both railways, also assert that `ST_PointOnSurface(geom)` lies on the track (`ST_DWithin(point, geom, 1e-9)`), not in the middle of the loop.
  - No row may be lost at import (Section 6). Put into `tiny.osm` a named, in-scope closed way (e.g. `natural=water`) whose ring osm2pgsql accepts and that is valid in 4326 but self-intersecting once projected to 3857 (e.g. a long, slanted edge with a vertex just beside it). The test checks the fixture itself first: in PostGIS, the ring as a 4326 polygon is `ST_IsValid`, and `ST_Transform(…, 3857)` of it is not (adjust the coordinates until both hold). Then assert that the imported `features` holds a row with that way's `osm_type`/`osm_id` and exactly its tags. Run the same import once more with a temporary copy of the config that lacks the `projection = 4326` setting, and print whether the row was dropped there.
