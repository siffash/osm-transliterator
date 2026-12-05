import { readdir, readFile } from "node:fs/promises";
import {
  detectLanguage,
  languages,
  transliterate,
  validateLanguage,
} from "transliterate-any-to-any";
import SerbianTransliteration from "@baxvis/serbian-transliteration";

const FIXTURE_DIR = new URL("../test/fixtures/", import.meta.url);

const TIER4 =
  "fi ka tr az sr hr bs mk id ms sq hy es it cs sk lv lt et ro bg kk tg hu pl sl vi ko hi mt ca pt de nl uk ru el sv no lb is bn da fr en th ur fa ar he zh ja".split(
    " ",
  );

const TARGETS = ["en", "de", "fr", "pl", "lt", "sr", "hu", "ru", "ja", "zh", "ar", "el"];

const args = process.argv.slice(2);
const verbose = args.includes("--verbose");
const wanted = args.filter(a => !a.startsWith("--"));

let failed = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failed++;
};
const detect = text => {
  try {
    return detectLanguage(text);
  } catch (err) {
    return `THROWS ${err.message}`;
  }
};
const translit = async (text, from, to) => {
  try {
    return await transliterate(text, { from, to, spelling: "established" });
  } catch (err) {
    return `ERROR ${err.message}`;
  }
};
const toLatin = text => SerbianTransliteration.toLatin(text).normalize("NFC");
const isCyrillicScript = text => {
  const letters = text.match(/\p{L}/gu) ?? [];
  return letters.length > 0 && letters.every(l => /\p{Script=Cyrillic}/u.test(l));
};

console.log("== Library contract checks");

const supported = Object.keys(languages);
const missing = TIER4.filter(c => !supported.includes(c));
const extra = supported.filter(c => !TIER4.includes(c));
check(
  "the library supports exactly the 52 codes of Section 3.2 Tier 4",
  supported.length === 52 && TIER4.length === 52 && !missing.length && !extra.length,
  `library has ${supported.length}; missing from library: [${missing}]; not in Tier 4: [${extra}]`,
);
check(
  "every language has a string .script",
  supported.every(c => typeof languages[c]?.script === "string" && languages[c].script.length > 0),
);
check(
  "validate('sr', Cyrillic) is false (the library's sr is Latin)",
  !validateLanguage("sr", "Београд"),
);
check("validate('sr', Latin) is true", validateLanguage("sr", "Beograd"));
check("validate('zh', pinyin) is false", !validateLanguage("zh", "Jíxiáng lù"));
check("validate('zh', Han) is true", validateLanguage("zh", "吉祥路"));
check("detectLanguage('Ђурђево') is undefined", detect("Ђурђево") === undefined);
check("detectLanguage('Szeged') is en", detect("Szeged") === "en");
check("detectLanguage('Aoraki') is en", detect("Aoraki") === "en");
check("detectLanguage('Brzeg') is en", detect("Brzeg") === "en");
check("detectLanguage on mixed scripts throws", String(detect("Иван Ivan")).startsWith("THROWS"));
check("detectLanguage('123') is undefined", detect("123") === undefined);
check(
  "toLatin('Ђурђево') is 'Đurđevo' and valid sr",
  toLatin("Ђурђево") === "Đurđevo" && validateLanguage("sr", "Đurđevo"),
);
check(
  "established fr → de keeps 'Montréal' unchanged",
  (await translit("Montréal", "fr", "de")) === "Montréal",
);
check(
  "established fr → lt re-spells 'Montréal'",
  (await translit("Montréal", "fr", "lt")) !== "Montréal",
);

const files = (await readdir(FIXTURE_DIR)).filter(f => f.endsWith(".json")).sort();

for (const file of files) {
  const fx = JSON.parse(await readFile(new URL(file, FIXTURE_DIR), "utf8"));
  if (wanted.length && !wanted.includes(fx.fixture)) continue;

  const { osmType, osmId, tags } = fx.feature;
  const { chain, countryCode } = fx.location;
  console.log(`\n== ${fx.fixture}  ${osmType}${osmId}  [${fx.provenance.status}]`);

  const own =
    tags.boundary === "administrative" && tags.default_language?.trim()
      ? tags.default_language
      : undefined;
  const raw = own ?? chain.find(c => c.defaultLanguage?.trim())?.defaultLanguage;
  const items = (raw ?? "")
    .split(";")
    .map(s => s.trim().toLowerCase().split(/[-_]/)[0])
    .filter(Boolean);
  const distinct = [...new Set(items)];
  const L = items.find(c => TIER4.includes(c));
  console.log(
    `  region: ${raw === undefined ? "none" : `default_language=${JSON.stringify(raw)}, L=${L ?? "(none of the 52)"}, ${distinct.length === 1 ? "single-language" : "multilingual"}`}; countryCode: ${countryCode ?? "none"}; chain: ${chain.map(c => c.id + (c.defaultLanguage !== undefined ? `=${c.defaultLanguage}` : "")).join(" > ") || "[]"}`,
  );

  const name = tags.name?.normalize("NFC");
  if (name !== undefined) {
    console.log(
      `  name ${JSON.stringify(name)}: detectLanguage → ${detect(name)}${L ? `; validate(${L}) → ${validateLanguage(L, name)}` : ""}; isCyrillicScript → ${isCyrillicScript(name)}`,
    );
  }

  const NAME_KEY = /^name:([A-Za-z]{2,3})(?:[-_][^:]*)?$/;
  const passing = [];
  for (const [key, value] of Object.entries(tags)) {
    const m = NAME_KEY.exec(key);
    if (!m) continue;
    const base = m[1].toLowerCase();
    if (!TIER4.includes(base)) continue;
    const ok = validateLanguage(base, value.normalize("NFC"));
    if (ok) passing.push({ base, key, value: value.normalize("NFC") });
    if (verbose || !ok) console.log(`  ${ok ? "pass" : "FAIL"}  ${key} = ${value}`);
  }
  console.log(`  ${passing.length} name:* tag(s) of the 52 pass validateLanguage`);

  const srCyrillic = Object.entries(tags).filter(
    ([k, v]) => /^name:sr([-_][^:]*)?$/i.test(k) && isCyrillicScript(v),
  );
  for (const [key, value] of srCyrillic) {
    const latin = toLatin(value);
    console.log(
      `  Serbian: toLatin(${key} = ${value}) → ${latin}; validate(sr) → ${validateLanguage("sr", latin)}`,
    );
  }
  if (name && isCyrillicScript(name) && !srCyrillic.some(([, v]) => v === name)) {
    const latin = toLatin(name);
    console.log(
      `  Serbian: toLatin(name) → ${latin}; validate(sr) → ${validateLanguage("sr", latin)}`,
    );
  }

  const probes = [];
  const byTag = passing.find(p => p.base === L);
  if (byTag) probes.push({ from: L, text: byTag.value, why: `${byTag.key}` });
  else if (L && distinct.length === 1 && name && validateLanguage(L, name))
    probes.push({ from: L, text: name, why: "bare name, single-language region" });
  const detected = name ? detect(name) : undefined;
  if (TIER4.includes(detected) && !probes.some(p => p.from === detected))
    probes.push({ from: detected, text: name, why: "detected" });
  if (!probes.length && srCyrillic.length)
    probes.push({ from: "sr", text: toLatin(srCyrillic[0][1]), why: "recovered Serbian" });
  if (!probes.length && name && isCyrillicScript(name) && validateLanguage("sr", toLatin(name)))
    probes.push({ from: "sr", text: toLatin(name), why: "recovered Serbian from name" });

  for (const p of probes) {
    console.log(`  from ${p.from} (${p.why}) ${JSON.stringify(p.text)}:`);
    for (const to of TARGETS.filter(t => t !== p.from)) {
      const same = languages[to].script === languages[p.from].script ? "  [same script]" : "";
      console.log(`      ${to}: ${await translit(p.text, p.from, to)}${same}`);
    }
  }
}

console.log(`\n${failed ? `${failed} contract check(s) FAILED` : "all contract checks passed"}`);
process.exitCode = failed ? 1 : 0;
