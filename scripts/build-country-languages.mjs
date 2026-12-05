import { readFile, writeFile } from "node:fs/promises";
import { languages } from "transliterate-any-to-any";

const USAGE =
  "usage: node scripts/build-country-languages.mjs <path to cldr-core/supplemental/territoryInfo.json>";
const COUNTED_STATUSES = new Set(["official", "de_facto_official"]);
const OUTPUT = new URL("../src/core/country-languages.ts", import.meta.url);

const source = process.argv[2];
if (!source) {
  console.error(USAGE);
  process.exit(1);
}

const data = JSON.parse(await readFile(source, "utf8"));
const territories = data?.supplemental?.territoryInfo;
if (typeof territories !== "object" || territories === null) {
  throw new Error(`${source}: no supplemental.territoryInfo`);
}

const supported = new Set(Object.keys(languages));
const entries = [];

for (const [territory, info] of Object.entries(territories)) {
  if (!/^[A-Z]{2}$/.test(territory)) continue;
  const official = new Set(
    Object.entries(info.languagePopulation ?? {})
      .filter(([, details]) => COUNTED_STATUSES.has(details._officialStatus))
      .map(([code]) => code.split("_")[0].toLowerCase()),
  );
  if (official.size !== 1) continue;
  const [language] = official;
  if (supported.has(language)) entries.push([territory.toLowerCase(), language]);
}

entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

const body = entries.map(([code, language]) => `  ${code}: "${language}",`).join("\n");
const output = `import type { Language } from "transliterate-any-to-any";

export const COUNTRY_LANGUAGES: Readonly<Record<string, Language>> = {
${body}
};

export const lookupCountryLanguage = (countryCode: string | undefined): Language | undefined => {
  if (countryCode === undefined) return undefined;
  const code = countryCode.trim().toLowerCase();
  return Object.hasOwn(COUNTRY_LANGUAGES, code) ? COUNTRY_LANGUAGES[code] : undefined;
};
`;

await writeFile(OUTPUT, output);
console.log(`wrote ${entries.length} entries to ${OUTPUT.pathname}`);
