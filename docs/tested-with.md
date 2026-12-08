# Tested with

- Node.js: v24.14.0
- osm2pgsql: osm2pgsql version 2.3.1
- PostgreSQL: PostgreSQL 19.0 (Homebrew) on aarch64-apple-darwin27.2.0, compiled by Apple clang version 21.0.0 (clang-2100.4.1.1), 64-bit
- PostGIS and GEOS: POSTGIS="3.7.0 0", GEOS="3.15.1-CAPI-1.21.2"
- Nominatim: 5.3.3 (`mediagis/nominatim:5.3.3` Docker image), import style `extratags`
- osmium: osmium version 1.19.1 (libosmium 2.23.1)

Data: Geofabrik `quebec-latest.osm.pbf` (OSM data as of 2026-12-04T21:19:52Z), the same file for both the `osm2pgsql` import and Nominatim.
