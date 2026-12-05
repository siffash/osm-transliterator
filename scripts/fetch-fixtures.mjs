import { readFile, writeFile } from "node:fs/promises";

const OVERPASS_URL = process.env.OVERPASS_URL ?? "https://overpass-api.de/api/interpreter";
const PAUSE_MS = Number(process.env.OVERPASS_PAUSE_MS ?? 5000);
const RETRY_MS = (process.env.OVERPASS_RETRY_MS ?? "10000,30000,60000").split(",").map(Number);
const FIXTURE_DIR = new URL("../test/fixtures/", import.meta.url);

const hasScript = (s, script) => new RegExp(`\\p{Script=${script}}`, "u").test(s ?? "");
const isCyrillic = s => hasScript(s, "Cyrillic") && !hasScript(s, "Latin");
const isLatin = s => hasScript(s, "Latin") && !hasScript(s, "Cyrillic");

const head = (seconds = 90) => `[out:json][timeout:${seconds}];`;
const BALKANS = "(40.5,13.0,47.5,24.0)";
const SERBIA = "(42.2,18.8,46.2,23.0)";

const SPECS = {
  montreal: {
    query: `${head()}
area["ISO3166-1"="CA"][admin_level=2]->.ca;
node(area.ca)["place"="city"]["name"="Montréal"];
out tags;
is_in->.a;
rel(pivot.a)["boundary"="administrative"];
out tags;`,
    accept: e =>
      e.type === "node" && e.tags["name:fr"] !== undefined && e.tags["name:en"] !== undefined,
    chain: true,
  },
  "sr-cyrl-and-latn": {
    query: `${head()}
nwr["name:sr-Cyrl"]["name:sr-Latn"]["name"]${BALKANS};
out tags 50;`,
    accept: e => isCyrillic(e.tags["name:sr-Cyrl"]) && isLatin(e.tags["name:sr-Latn"]),
  },
  "sr-cyrl-only": {
    constructedIfMissing: true,
    query: `${head(180)}
nwr["name:sr-Cyrl"][!"name:sr-Latn"][!"name:sr"]["name"];
out tags 50;`,
    accept: e => isCyrillic(e.tags["name:sr-Cyrl"]),
  },
  "sr-bare-cyrillic": {
    query: `${head()}
nwr["place"~"^(city|town)$"]["name:sr"]["name:sr-Latn"]["name:en"]${SERBIA};
out tags 50;`,
    accept: e => isCyrillic(e.tags["name:sr"]) && isLatin(e.tags["name:sr-Latn"]),
  },
  "fr-fr-and-fr-ca": {
    constructedIfMissing: true,
    query: `${head(180)}
nwr["name:fr-FR"]["name:fr-CA"];
out tags 50;`,
    accept: e => e.tags["name:fr-FR"] !== e.tags["name:fr-CA"],
  },
};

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
        headers: { "user-agent": "osm-transliterator-fixtures/0.1" },
        body: new URLSearchParams({ data: query }),
      });
    } catch (err) {
      throw new Error(`could not reach ${OVERPASS_URL} (${err.cause?.code ?? err.message})`);
    }

    if (res.ok) {
      let json;
      try {
        json = await res.json();
      } catch {
        throw new Error("Overpass answered HTTP 200 but not with JSON");
      }
      if (json.remark && /error|timed out/i.test(json.remark))
        throw new Error(`Overpass remark: ${json.remark}`);
      return (json.elements ?? []).filter(e => e.tags);
    }

    const busy = [429, 502, 503, 504].includes(res.status);
    if (busy && attempt < RETRY_MS.length) {
      const wait = Math.max(RETRY_MS[attempt], Number(res.headers.get("retry-after") ?? 0) * 1000);
      console.log(
        `  Overpass is busy (HTTP ${res.status}); retrying in ${Math.round(wait / 1000)}s (${attempt + 1}/${RETRY_MS.length})`,
      );
      await sleep(wait);
      continue;
    }
    throw new Error(
      busy
        ? `Overpass still busy (HTTP ${res.status}) after ${attempt} retries; try again later`
        : `Overpass answered HTTP ${res.status}: ${plainText(await res.text())}`,
    );
  }
}

const args = process.argv.slice(2);
const force = args.includes("--force");
const requested = args.filter(a => !a.startsWith("--"));
const names = requested.length ? requested : Object.keys(SPECS);
const counts = { fetched: 0, kept: 0, skipped: 0, failed: 0 };

for (const name of names) {
  const spec = SPECS[name];
  if (!spec) {
    console.error(`✗ ${name}: no fetch spec (unknown name, or constructed on purpose)`);
    counts.failed++;
    continue;
  }

  const file = new URL(`${name}.json`, FIXTURE_DIR);
  const fixture = JSON.parse(await readFile(file, "utf8"));
  if (fixture.provenance?.status === "verified" && !force) {
    console.log(
      `· ${name}: already verified (${fixture.feature.type}/${fixture.feature.id}); use --force to re-fetch`,
    );
    counts.skipped++;
    continue;
  }

  if (counts.fetched + counts.kept + counts.failed > 0) await sleep(PAUSE_MS);

  try {
    const elements = await overpass(spec.query);
    const feature = elements.find(spec.accept);
    const now = new Date();

    if (!feature) {
      if (!spec.constructedIfMissing)
        throw new Error(
          `none of the ${elements.length} returned elements passed the acceptance check`,
        );
      fixture.provenance = {
        status: "constructed",
        detail: `Hand-constructed. An Overpass search on ${now.toISOString().slice(0, 10)} found no real feature with this tag pattern (${elements.length} candidate(s) returned, none passed the check). Negative ids mark synthetic objects.`,
        source: OVERPASS_URL,
        query: spec.query,
        retrievedAt: now.toISOString(),
      };
      await writeFile(file, JSON.stringify(fixture, null, 2) + "\n");
      console.log(
        `· ${name}: no real example exists (${elements.length} candidates); recorded that and kept the constructed fixture`,
      );
      counts.kept++;
      continue;
    }

    const boundaryChain = spec.chain
      ? elements
          .filter(
            e =>
              e.type === "relation" &&
              e.tags.boundary === "administrative" &&
              Number.isFinite(Number(e.tags.admin_level)),
          )
          .sort((a, b) => Number(b.tags.admin_level) - Number(a.tags.admin_level))
          .map(({ type, id, tags }) => ({ type, id, tags }))
      : [];

    fixture.provenance = {
      status: "verified",
      detail:
        "Tags copied verbatim from Overpass. Re-run scripts/fetch-fixtures.mjs --force to refresh; they drift as OSM is edited.",
      source: OVERPASS_URL,
      query: spec.query,
      retrievedAt: now.toISOString(),
    };
    fixture.feature = { type: feature.type, id: feature.id, tags: feature.tags };
    fixture.boundaryChain = boundaryChain;
    await writeFile(file, JSON.stringify(fixture, null, 2) + "\n");
    counts.fetched++;

    console.log(
      `✓ ${name}: ${feature.type}/${feature.id} "${feature.tags.name ?? ""}" (${Object.keys(feature.tags).length} tags)`,
    );
    for (const c of boundaryChain) {
      console.log(
        `    admin_level ${c.tags.admin_level}  ${c.tags.name ?? c.id}  default_language=${c.tags.default_language ?? "(not set)"}`,
      );
    }
  } catch (err) {
    console.error(`✗ ${name}: ${err.message}`);
    counts.failed++;
  }
}

console.log(
  `\n${counts.fetched} fetched, ${counts.kept} kept as constructed, ${counts.skipped} already verified, ${counts.failed} failed`,
);
process.exitCode = counts.failed ? 1 : 0;
