import { readFile, writeFile } from "node:fs/promises";

const OVERPASS_URL = process.env.OVERPASS_URL ?? "https://overpass-api.de/api/interpreter";
const PAUSE_MS = Number(process.env.OVERPASS_PAUSE_MS ?? 5000);
const RETRY_MS = (process.env.OVERPASS_RETRY_MS ?? "10000,30000,60000,120000")
  .split(",")
  .map(Number);
const FIXTURE_DIR = new URL("../test/fixtures/", import.meta.url);

const REAL = {
  montreal: {
    ref: ["node", 299790200],
    foundBy:
      'area["ISO3166-1"="CA"][admin_level=2]->.ca; node(area.ca)["place"="city"]["name"="Montréal"];',
  },
  "sr-cyrl-and-latn": {
    ref: ["node", 2635720846],
    foundBy: 'nwr["name:sr-Cyrl"]; (all 9 objects worldwide with this key, 2026-12-05)',
  },
  "sr-cyrl-only": {
    ref: ["node", 14201334617],
    foundBy: 'nwr["name:sr-Cyrl"]; (all 9 objects worldwide with this key, 2026-12-05)',
    derive: tags => {
      const { "name:sr-Latn": removed, ...rest } = tags;
      if (removed === undefined) throw new Error("expected a name:sr-Latn tag to remove");
      return rest;
    },
    deriveDetail:
      "Derived from a real feature: name:sr-Latn removed, every other tag verbatim. On 2026-12-05 taginfo and Overpass found name:sr-Cyrl on 9 objects worldwide, and every one also had name:sr or name:sr-Latn, so no real feature has this pattern.",
  },
  "sr-bare-cyrillic": {
    ref: ["node", 30361231],
    foundBy:
      'nwr["place"~"^(city|town)$"]["name:sr"]["name:sr-Latn"]["name:en"](42.2,18.8,46.2,23.0);',
  },
  "zh-mistagged-latin": {
    ref: ["way", 154210572],
    foundBy:
      'taginfo values of name:zh in Latin script, then nwr["name:zh"="Jíxiáng lù"]; (2026-12-05)',
  },
  "en-accented-only": {
    ref: ["way", 519330802],
    foundBy:
      "a whole-feature skip of the full run over the Geofabrik Quebec extract (2026-12-06), then way(519330802);",
  },
};

const TYPE_LETTER = { node: "N", way: "W", relation: "R" };

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const plainText = html =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);

async function overpass(query) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(OVERPASS_URL, {
        method: "POST",
        headers: { "user-agent": "osm-transliterator-fixtures/0.2" },
        body: new URLSearchParams({ data: query }),
      });
    } catch (err) {
      throw new Error(`could not reach ${OVERPASS_URL} (${err.cause?.code ?? err.message})`, {
        cause: err,
      });
    }

    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }

    if (res.ok && json) {
      if (json.remark && /error|timed out/i.test(json.remark))
        throw new Error(`Overpass remark: ${json.remark}`);
      return json.elements ?? [];
    }

    const busy = [429, 502, 503, 504].includes(res.status) || (res.ok && !json);
    if (busy && attempt < RETRY_MS.length) {
      const wait = Math.max(RETRY_MS[attempt], Number(res.headers.get("retry-after") ?? 0) * 1000);
      console.log(
        `  Overpass is busy (HTTP ${res.status}); retrying in ${Math.round(wait / 1000)}s (${attempt + 1}/${RETRY_MS.length})`,
      );
      await sleep(wait);
      continue;
    }
    throw new Error(`Overpass answered HTTP ${res.status}: ${plainText(text)}`);
  }
}

const featureQuery = (type, id) => `[out:json][timeout:90];
${type}(${id});
out center;`;

const chainQuery = (lat, lon) => `[out:json][timeout:90];
is_in(${lat},${lon})->.a;
rel(pivot.a)["boundary"="administrative"];
out tags;`;

function buildLocation(boundaries) {
  const levelled = boundaries
    .filter(b => b.type === "relation" && /^\d+$/.test(b.tags.admin_level ?? ""))
    .sort((a, b) => Number(b.tags.admin_level) - Number(a.tags.admin_level));
  const chain = levelled.map(b => {
    const item = { id: `R${b.id}` };
    if (b.tags.default_language !== undefined) item.defaultLanguage = b.tags.default_language;
    return item;
  });
  const country = levelled.find(b => b.tags.admin_level === "2");
  const code = (country?.tags["ISO3166-1:alpha2"] ?? country?.tags["ISO3166-1"] ?? "")
    .trim()
    .toLowerCase();
  const location = code ? { chain, countryCode: code } : { chain };
  const names = levelled.map(b => ({
    id: `R${b.id}`,
    name: b.tags.name ?? null,
    adminLevel: Number(b.tags.admin_level),
  }));
  return { location, names };
}

const args = process.argv.slice(2);
const requested = args.filter(a => !a.startsWith("--"));
const names = requested.length ? requested : Object.keys(REAL);
const counts = { fetched: 0, failed: 0 };

for (const [index, name] of names.entries()) {
  const spec = REAL[name];
  if (!spec) {
    console.error(`✗ ${name}: not a real-data fixture (unknown name, or hand-constructed)`);
    counts.failed++;
    continue;
  }
  if (index > 0) await sleep(PAUSE_MS);

  const file = new URL(`${name}.json`, FIXTURE_DIR);
  let previous = {};
  try {
    previous = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  try {
    const [type, id] = spec.ref;
    const fq = featureQuery(type, id);
    const element = (await overpass(fq)).find(e => e.type === type && e.id === id);
    if (!element?.tags) throw new Error(`${type}/${id} not found, or has no tags`);
    const lat = element.lat ?? element.center?.lat;
    const lon = element.lon ?? element.center?.lon;
    if (lat === undefined || lon === undefined) throw new Error(`${type}/${id} has no position`);

    await sleep(PAUSE_MS);
    const cq = chainQuery(lat, lon);
    const { location, names: boundaries } = buildLocation(await overpass(cq));

    const tags = spec.derive ? spec.derive(element.tags) : element.tags;
    const now = new Date().toISOString();
    const fixture = {
      fixture: name,
      covers: previous.covers ?? "TODO",
      provenance: {
        status: spec.derive ? "derived" : "verified",
        detail: [
          spec.deriveDetail,
          `Tags copied from ${type}/${id} on openstreetmap.org via Overpass; they drift as OSM is edited. Refresh with \`node scripts/fetch-fixtures.mjs ${name}\`.`,
          "location approximates what adapter/boundaries builds (Section 7.1): every administrative relation with a numeric admin_level that contains the feature's position (Overpass is_in), nearest first; countryCode from the admin_level 2 relation's ISO3166-1 tag.",
        ]
          .filter(Boolean)
          .join(" "),
        foundBy: spec.foundBy,
        source: OVERPASS_URL,
        queries: [fq, cq],
        retrievedAt: now,
        boundaries,
      },
      feature: { osmType: TYPE_LETTER[type], osmId: id, tags },
      location,
    };
    await writeFile(file, JSON.stringify(fixture, null, 2) + "\n");
    counts.fetched++;

    console.log(
      `✓ ${name}: ${type}/${id} "${tags.name ?? ""}" (${Object.keys(tags).length} tags${spec.derive ? ", derived" : ""})`,
    );
    for (const b of boundaries) {
      const item = location.chain.find(c => c.id === b.id);
      console.log(
        `    admin_level ${b.adminLevel}  ${b.id} ${b.name ?? ""}  default_language=${item.defaultLanguage ?? "(none)"}`,
      );
    }
    if (location.countryCode) console.log(`    countryCode ${location.countryCode}`);
  } catch (err) {
    console.error(`✗ ${name}: ${err.message}`);
    counts.failed++;
  }
}

console.log(`\n${counts.fetched} fetched, ${counts.failed} failed`);
process.exitCode = counts.failed ? 1 : 0;
