local tables = {}

tables.features = osm2pgsql.define_table{
    name = 'features',
    ids = { type = 'any', id_column = 'osm_id', type_column = 'osm_type', create_index = 'always' },
    columns = {
        { column = 'tags', type = 'jsonb' },
        { column = 'geom', type = 'geometry', projection = 4326 },
    },
    indexes = {
        { column = 'geom', method = 'gist' }
    },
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
