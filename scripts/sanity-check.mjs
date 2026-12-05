import { readdir, readFile } from "node:fs/promises";
import { transliterate, validateLanguage, languages } from "transliterate-any-to-any";
import SerbianTransliteration from "@baxvis/serbian-transliteration";

const FIXTURE_DIR = new URL("../test/fixtures/", import.meta.url);

const PLAN_LANGS =
  "sr hr bs mk fi ka tr az id ms sq hy es it cs sk lv lt et ro bg kk hu pl sl vi ko hi mt ca pt de nl uk ru el sv no lb is bn da fr en ur fa ar he zh ja".split(
    " ",
  );

const TARGETS = ["en", "de", "ru", "ja", "ar", "zh", "el", "ko"];

const args = process.argv.slice(2);
const verbose = args.includes("--verbose");
const fromArg = args
  .find(a => a.startsWith("--from="))
  ?.slice("--from=".length)
  .split(",")
  .filter(Boolean);
const wanted = args.filter(a => !a.startsWith("--"));

let failed = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failed++;
};
const rejects = async fn => {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
};

console.log("== Library contract checks (assumptions the plan relies on)");

const supported = Object.keys(languages);
const missing = PLAN_LANGS.filter(c => !supported.includes(c));
const extra = supported.filter(c => !PLAN_LANGS.includes(c));
check(
  "library supports exactly the 50 codes listed in Plan 3.2 Tier 3",
  supported.length === 50 && !missing.length && !extra.length,
  `library has ${supported.length}; missing from library: [${missing}]; not in plan: [${extra}]`,
);
check(
  "every language has a string .script  (the [same script] flags and fill preview below depend on it)",
  supported.every(c => typeof languages[c]?.script === "string" && languages[c].script.length > 0),
  supported.filter(c => typeof languages[c]?.script !== "string").join(" "),
);
check(
  "validate('sr', Cyrillic) is false  (Plan 3.1: the library's sr is Latin-script)",
  validateLanguage("sr", "Београд") === false,
);
check("validate('sr', Latin) is true", validateLanguage("sr", "Beograd") === true);
check(
  "validate('zh', pinyin) is false  (mistagged-script fixture)",
  validateLanguage("zh", "Shànghǎi") === false,
);
check("validate('zh', Han) is true", validateLanguage("zh", "上海") === true);
check(
  "validate('en', Georgian) is false  (README example)",
  validateLanguage("en", "ლევან") === false,
);

let threw = false;
try {
  validateLanguage("fr", "");
  validateLanguage("fr", "1234");
} catch {
  threw = true;
}
check("validateLanguage does not throw on empty / digit-only text  (Plan Section 1)", !threw);

const batch = await transliterate(["Montréal", "Québec"], { from: "fr", to: "ru" });
check(
  "array in -> array out, same length and order  (Plan Section 1)",
  Array.isArray(batch) && batch.length === 2,
  JSON.stringify(batch),
);
check(
  "a script mismatch throws  (README example)",
  await rejects(() => transliterate("ლევან", { from: "en", to: "zh" })),
);
const wholeBatch = await rejects(() =>
  transliterate(["Montréal", "Москва"], { from: "fr", to: "ru" }),
);
console.log(
  `  info one bad entry inside a batch ${wholeBatch ? "rejects the WHOLE batch, so the pre-flush validation in Step 7 is required, not just a safety net" : "does not throw"}`,
);

function fillPreview(tags, sourceCode) {
  const noTag = [];
  const invalid = [];
  for (const code of Object.keys(languages)) {
    if (code === sourceCode) continue;
    const candidates = Object.entries(tags).filter(([k]) =>
      new RegExp(`^name:${code}(?:[-_].*)?$`).test(k),
    );
    if (candidates.some(([, v]) => validateLanguage(code, v))) continue;
    if (tags[`name:${code}:x-translit`] !== undefined) continue;
    (candidates.length ? invalid : noTag).push({
      code,
      clobbers: tags[`name:${code}`] !== undefined,
    });
  }
  const all = [...noTag, ...invalid];
  const others = Object.keys(languages).length - (sourceCode ? 1 : 0);
  console.log(
    `  fill preview (Plan 3.3): ${all.length} of ${others} other languages have no usable name:<lang>`,
  );
  if (!all.length) return;
  console.log(
    `    no name:<lang> tag at all (${noTag.length}): ${noTag.map(x => x.code).join(" ") || "-"}`,
  );
  console.log(
    `    tag exists but fails the script check (${invalid.length}): ${invalid.map(x => x.code + (x.clobbers ? " [name:" + x.code + " would be OVERWRITTEN]" : "")).join(" ") || "-"}`,
  );
  const byScript = {};
  for (const { code } of all)
    byScript[languages[code].script] = (byScript[languages[code].script] ?? 0) + 1;
  console.log(
    `    target scripts: ${Object.entries(byScript)
      .map(([s, n]) => `${s} x${n}`)
      .join(", ")}`,
  );
  const srcScript = languages[sourceCode]?.script;
  if (srcScript) {
    const same = all.filter(({ code }) => languages[code].script === srcScript).length;
    console.log(
      `    same script as the source (${sourceCode} = ${srcScript}): ${same} of ${all.length}`,
    );
  }
}

const show = s =>
  s === undefined
    ? "-"
    : JSON.stringify(s).replace(
        /\p{M}/gu,
        m => `\\u${m.codePointAt(0).toString(16).padStart(4, "0")}`,
      );
const VALIDATE_CASES = [
  ["fr", "Route 66", "digits", true],
  ["fr", "L'Île-Bizard", "apostrophe + hyphen", true],
  ["fr", "Rue Sainte-Catherine Ouest (Montréal)", "parentheses", true],
  ["fr", "Montre\u0301al", "decomposed é (NFD)", true],
  ["fr", "", "empty string"],
  ["fr", "   ", "whitespace only"],
  ["ru", "2-я улица", "digits + Cyrillic", true],
  ["zh", "Starbucks 星巴克", "Latin + Han, as zh"],
  ["en", "Starbucks 星巴克", "Latin + Han, as en"],
  ["ja", "東京都", "kanji only, as ja", true],
  ["zh", "東京都", "kanji only, as zh", true],
  ["zh", "モントリオール", "katakana, as zh", false],
  ["sr", "Beograd Београд", "Latin + Cyrillic, as sr"],
  ["sr", "Đakovo", "Latin with Đ, as sr", true],
];
const CYRILLIC_CASES = [
  ["Београд", "plain Cyrillic", true],
  ["27. марта", "digits + Cyrillic", true],
  ["Београд, Србија", "punctuation + Cyrillic", true],
  ["Нови Сад 2", "Cyrillic + digit", true],
  ["Београд Beograd", "Cyrillic + Latin", false],
  ["", "empty string"],
];
console.log("\n== Messy real-world values (info only)");
for (const [lang, text, what, expected] of VALIDATE_CASES) {
  let got;
  try {
    got = validateLanguage(lang, text);
  } catch (err) {
    got = `THROWS ${err.message}`;
  }
  console.log(
    `  validate('${lang}', ${show(text)}) -> ${got}   (${what})${expected !== undefined && got !== expected ? "   <-- unexpected" : ""}`,
  );
}
for (const [text, what, expected] of CYRILLIC_CASES) {
  let got;
  let latin;
  try {
    got = SerbianTransliteration.isCyrillic(text);
    latin = SerbianTransliteration.toLatin(text);
  } catch (err) {
    got = `THROWS ${err.message}`;
  }
  console.log(
    `  isCyrillic(${show(text)}) -> ${got}; toLatin -> ${show(latin)}   (${what})${expected !== undefined && got !== expected ? "   <-- unexpected" : ""}`,
  );
}

const files = (await readdir(FIXTURE_DIR)).filter(f => f.endsWith(".json")).sort();

for (const file of files) {
  const fx = JSON.parse(await readFile(new URL(file, FIXTURE_DIR), "utf8"));
  if (wanted.length && !wanted.includes(fx.fixture)) continue;

  const { type, id, tags } = fx.feature;
  console.log(`\n== ${fx.fixture}  ${type}/${id}  [${fx.provenance.status}]`);
  if (fx.provenance.status !== "verified") {
    console.log(
      "  note: not live OSM data, so this shows library behaviour on the fixture text only",
    );
  }

  const holder = [fx.feature, ...(fx.boundaryChain ?? [])].find(x => x.tags?.default_language);
  const tier1 = holder
    ? {
        raw: holder.tags.default_language,
        code: holder.tags.default_language.split(/[-_]/)[0].toLowerCase(),
        from: holder.tags.name ?? holder.id,
      }
    : undefined;
  console.log(
    `  Tier 1 language from the boundary chain: ${tier1 ? `${tier1.code} (default_language=${tier1.raw} on ${tier1.from})${languages[tier1.code] ? "" : " - NOT one of the 50"}` : "none"}`,
  );

  const NAME_KEY = /^name:([A-Za-z]{2,3})(?:[-_:].*)?$/;
  const found = [];
  const failedTags = [];
  const ignored = [];
  let passed = 0;
  for (const [key, value] of Object.entries(tags)) {
    const m = NAME_KEY.exec(key);
    if (!m || key.endsWith(":x-translit")) continue;
    const base = m[1].toLowerCase();
    if (!languages[base]) {
      ignored.push(key);
      if (verbose) console.log(`  ${key} = ${value}   base "${base}" is not one of the 50`);
      continue;
    }
    const ok = validateLanguage(base, value);
    if (ok) {
      passed++;
      found.push({ base, key, value });
    } else {
      failedTags.push(`${key} = ${value}`);
    }
    if (verbose) console.log(`  ${key} = ${value}   validate(${base}): ${ok ? "pass" : "FAIL"}`);
  }
  console.log(
    `  name:* tags: ${passed} pass the script check, ${failedTags.length} FAIL, ${ignored.length} ignored (base code not among the 50)`,
  );
  for (const f of failedTags) console.log(`    FAIL  ${f}`);

  const byBase = new Map();
  for (const p of found)
    if (!byBase.has(p.base) || p.key === `name:${p.base}`) byBase.set(p.base, p);
  const probes = [...byBase.values()];

  const srValues = Object.entries(tags)
    .filter(([k]) => /^name:sr([-_]|$)/.test(k))
    .map(([, v]) => v);
  if (srValues.length) {
    const cyrillic = srValues.find(v => SerbianTransliteration.isCyrillic(v));
    const mapperLatin = srValues.find(v => validateLanguage("sr", v));
    if (cyrillic) {
      const recovered = SerbianTransliteration.toLatin(cyrillic);
      const compare =
        mapperLatin === undefined
          ? ""
          : recovered === mapperLatin
            ? "  (= the mapper's own Latin tag)"
            : `  (DIFFERENT from the mapper's Latin tag "${mapperLatin}")`;
      console.log(
        `  Serbian recovery: toLatin("${cyrillic}") -> "${recovered}"${compare}; validate(sr) on result: ${validateLanguage("sr", recovered) ? "pass" : "FAIL"}`,
      );
      if (mapperLatin === undefined)
        probes.push({ base: "sr", key: "(recovered)", value: recovered });
    }
  }

  const chosen = fromArg
    ? probes.filter(p => fromArg.includes(p.base))
    : [...probes]
        .sort((a, b) => Number(b.base === tier1?.code) - Number(a.base === tier1?.code))
        .slice(0, 2);
  for (const p of chosen) {
    console.log(`  from ${p.base} (${p.key} "${p.value}"):`);
    for (const to of TARGETS.filter(t => t !== p.base)) {
      const same = languages[to].script === languages[p.base].script ? "   [same script]" : "";
      try {
        console.log(`      ${to}: ${await transliterate(p.value, { from: p.base, to })}${same}`);
      } catch (err) {
        console.log(`      ${to}: ERROR ${err.message}`);
      }
    }
  }

  fillPreview(tags, tier1 && languages[tier1.code] ? tier1.code : chosen[0]?.base);
}

console.log(`\n${failed ? `${failed} contract check(s) FAILED` : "all contract checks passed"}`);
process.exitCode = failed ? 1 : 0;
