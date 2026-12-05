CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE features (
    osm_type char(1) NOT NULL,
    osm_id   bigint  NOT NULL,
    tags     jsonb,
    geom     geometry(Geometry, 4326)
);
CREATE INDEX ON features USING btree (osm_type, osm_id);
