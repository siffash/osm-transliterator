# Task 9. Write the `osm2pgsql` import config (Sections 6, 3.3)

Spec: [3.3 Fill missing languages](../spec/03.3-fill-missing-languages.md), [4 Feature scope](../spec/04-feature-scope.md), [6 Architecture](../spec/06-architecture.md)

- [ ] Create `import/features.lua` with this content:

```lua
local tables = {}

tables.features = osm2pgsql.define_table{
    name = 'features',
    ids = { type = 'any', id_column = 'osm_id', type_column = 'osm_type', create_index = 'always' },
    columns = {
        { column = 'tags', type = 'jsonb' },
        { column = 'geom', type = 'geometry', projection = 4326 },
    },
    indexes = {}
}

local function is_kept(tags)
    if tags.boundary == 'administrative' then return true end
    for key in pairs(tags) do
        if key == 'name' or key:sub(1, 5) == 'name:' then return true end
    end
    return false
end

local area_values = {
    highway = { services = true, rest_area = true },
    railway = { station = true },
    aerialway = { station = true },
    waterway = { riverbank = true, dock = true, boatyard = true },
}
local linear_keys = { 'highway', 'railway', 'waterway', 'barrier', 'aerialway' }
local linear_values = {
    natural = { cliff = true, ridge = true, arete = true, tree_row = true },
    aeroway = { runway = true, taxiway = true },
    leisure = { track = true, slipway = true },
    historic = { citywalls = true },
    man_made = { embankment = true, dyke = true, breakwater = true, groyne = true, pier = true, pipeline = true },
}

local function is_area(tags)
    if tags.area == 'yes' then return true end
    if tags.area == 'no' then return false end
    for _, key in ipairs(linear_keys) do
        local value = tags[key]
        if value and not (area_values[key] and area_values[key][value]) then return false end
    end
    for key, values in pairs(linear_values) do
        if values[tags[key]] then return false end
    end
    return true
end

function osm2pgsql.process_node(object)
    if not is_kept(object.tags) then return end
    tables.features:insert({ tags = object.tags, geom = object:as_point() })
end

function osm2pgsql.process_way(object)
    if not is_kept(object.tags) then return end
    local geom = (object.is_closed and is_area(object.tags))
        and object:as_polygon()
        or object:as_linestring()
    tables.features:insert({ tags = object.tags, geom = geom })
end

function osm2pgsql.process_relation(object)
    if not is_kept(object.tags) then return end
    local rtype = object.tags.type
    if rtype == 'multipolygon' or rtype == 'boundary' then
        tables.features:insert({ tags = object.tags, geom = object:as_multipolygon() })
    elseif rtype == 'waterway' then
        tables.features:insert({ tags = object.tags, geom = object:as_multilinestring() })
    end
end
```

What it does, and what must stay true if it is ever edited:

- It makes exactly one table, `features`, matching Section 6's schema contract (and what Section 3.3's write query assumes).
- `ids = { type = 'any', … }` makes `osm2pgsql` fill both `osm_id` and `osm_type`, for nodes, ways and relations alike.
- `projection = 4326` is required, not a style choice (Section 6). Task 10's smoke test guards this.
- `create_index = 'always'` forces the `(osm_type, osm_id)` index even under the `--slim --drop` import (Task 10).
- `indexes = {}` switches off the GIST index on `geom` that `osm2pgsql` would otherwise add (Section 6). The id index is still built, so `features` has exactly one index, the same as `test/setup.sql` (Task 10's smoke test checks both).
- Only objects with a `name` or a `name:*` key, or with `boundary=administrative`, are imported; every other object is skipped. That keeps every row a run reads (its scope needs a `name` or `name:*` key, Section 4), every boundary the boundary index copies (Section 7.1, named or not), and every row the export compares (those with a `name:*` key, Section 8). It leaves out the bulk of an extract (unnamed buildings, roads, address points and the like), which no part of the tool reads.
- Nodes become points. Ways become lines, unless they are closed and `is_area` says they are an area: those become polygons. `is_area` honours an explicit `area=yes` or `area=no` first. Otherwise the tag rules decide: roads, railways, rivers, barriers, runways, running tracks, city walls, piers and the like stay lines, and everything else is an area, a closed `natural=coastline` (an island) and a closed `boundary=administrative` way included. Unlike osm2pgsql's example configs, which list the _area_ keys, this config lists the _linear_ keys and values, because every other in-scope class (Section 4) is drawn as an area. When unsure whether a value is linear, storing an area as a line is the smaller error (Section 6).
- Relations are kept only for `type=boundary`, `type=multipolygon` and `type=waterway`; anything else is skipped.
- `geom` can be NULL (a relation the extract cuts off, or a closed way whose outline crosses itself). Those rows are kept on purpose, with no `not_null` on `geom` (Section 6).
- [ ] Create `test/setup.sql` with this content. The integration tests of Tasks 12, 13 and 15 don't run `osm2pgsql`; they use a throwaway database set up from this one file:

```sql
CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE features (
    osm_type char(1) NOT NULL,
    osm_id   bigint  NOT NULL,
    tags     jsonb,
    geom     geometry(Geometry, 4326)
);
CREATE INDEX ON features USING btree (osm_type, osm_id);
```

- It gives the tests the same `features` table the Lua config builds, without `osm2pgsql`. Task 10's smoke test catches any difference.
- The SRID must be 4326, the `projection` that `import/features.lua` sets. Task 10 confirms it.
- It deliberately has no `osm_transliterator_checkpoint` table (Task 13 holds its single definition). A test that needs the table gets it from the tool's create function.
- How tests use it: each integration-test run creates a throwaway database (e.g. with `createdb`), runs `test/setup.sql` in it, inserts rows directly with SQL, and drops the database at the end.
- Tests reach PostgreSQL through `PGHOST`, `PGPORT`, `PGUSER` and `PGPASSWORD`. The user needs permission to create databases and to create the PostGIS extension, normally a superuser's. Two ways to handle that:
  - **(A) On your own machine:** connect the tests as a superuser.
  - **(B) On a shared server:** have an administrator enable PostGIS once in the `template1` database (every database `createdb` makes afterwards already has it), and delete the `CREATE EXTENSION IF NOT EXISTS postgis;` line from `test/setup.sql`. The tests can then run as an ordinary user who may create databases.
