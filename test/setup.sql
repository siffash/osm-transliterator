CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE features (
    osm_type char(1) NOT NULL,
    osm_id   bigint  NOT NULL,
    tags     jsonb,
    geom     geometry(Geometry, 4326)
);
CREATE INDEX ON features USING btree (osm_type, osm_id);
CREATE INDEX ON features USING gist (geom);

CREATE TABLE osm2pgsql_properties (
    property text NOT NULL PRIMARY KEY,
    value    text NOT NULL
);
INSERT INTO osm2pgsql_properties (property, value) VALUES ('current_timestamp', '2026-12-04T21:19:52Z');
