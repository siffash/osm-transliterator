# osm-transliterator — Plan

Build order for `docs/spec.md`. Do the tasks in order; later tasks depend on earlier ones.

- "Section N" means the spec's Section N.
- Each task names what to build and the tests to write before moving on. Run `npm run typecheck` and `npx vitest run` at the end of every task (Task 1 sets them up); a task's `*.integration.test.ts` tests run through `npm run test:integration` instead (Task 1).
- Library results quoted "on 1.4.58" were observed with `transliterate-any-to-any` 1.4.58 (the minimum version, Section 1).
- `@baxvis/serbian-transliteration` results (`toLatin`, `isCyrillic`) quoted "on the installed version" were observed with 1.0.0.

## Phase 0 — Setup & Validation

### Task 1. Project scaffolding (Sections 6, 7)
- [ ] `npm init`; in `package.json` set `"type": "module"` and `"engines": {"node": ">=22.18"}`.
- [ ] `npm i -D typescript@6 tsdown vitest @types/node @types/pg`; `npm i pg transliterate-any-to-any@^1.4.58 @baxvis/serbian-transliteration`. (TypeScript 6, not 7: Section 6.)
- [ ] `tsconfig.json`:
  - a modern `target` (e.g. `ES2023`), `module: ESNext`, `moduleResolution: Bundler`. The code is bundled by tsdown and run by vitest, so relative imports need no file extension (`module: nodenext` would require `.js` on every one);
  - `strict: true`;
  - `types: ["node"]`: TypeScript 6+ no longer loads `@types/node` by itself, so without it every `node:` import fails the type check;
  - `skipLibCheck: true`: some packages' own type files (rolldown's among them, the bundler tsdown is built on) fail to check against an `ES2023` target;
  - `noEmit: true`: tsdown builds, `tsc` only checks.
  Add the script `"typecheck": "tsc"`. Neither tsdown nor vitest checks types, so this is the only type check.
- [ ] `tsdown.config.ts`: named entries `entry: { index: 'src/index.ts', cli: 'src/cli.ts' }` (library and executable), ESM output, `dts: true`. Use names, not a list of files (Section 6, Build). tsdown 0.23 builds `dist/index.mjs` and `dist/cli.mjs` (note `.mjs`) plus shared chunks. If your tsdown version names them differently, use its names wherever this plan says `dist/cli.mjs`, `dist/index.mjs` or `dist/transliteration-worker.mjs`. Task 17 adds the third entry, `'transliteration-worker': 'src/adapter/transliteration-worker.ts'`, once that file exists.
- [ ] `package.json`:
  - `"bin": { "osm-transliterator": "dist/cli.mjs" }`, the path `npx tsdown` really produces for `src/cli.ts`;
  - `"exports"` pointing at `dist/index.mjs`, with types `dist/index.d.mts`;
  - `"files": ["dist", "import"]`. This publishes `dist/` even if it is git-ignored (including Task 17's worker), and ships `import/features.lua` (Task 9), which whoever installs the package needs to build the `features` table. Task 18 checks it.
- [ ] `vitest.config.ts` (defaults otherwise), with one convention from the start:
  - Tests that need a real service (PostgreSQL, `osm2pgsql`, Nominatim), or the built files in `dist/` (Task 15's two "(process)" tests, Task 17's pool tests), are named `*.integration.test.ts`.
  - They are excluded from the default `npx vitest run`, which stays fast and needs no database or build.
  - They run through their own script, which builds first, so they always run against fresh files: e.g. `"test:integration": "tsdown && vitest run <your options for selecting them>"`, or a `pretest:integration` script that runs `tsdown`.
  - They get their PostgreSQL connection from the standard `PG*` environment variables (Task 9) and the Nominatim base URL from `NOMINATIM_URL` (Task 11).
- [ ] Folder structure (Section 7):
  - `src/index.ts` (`planFeature`, Task 8, and the library exports);
  - `src/core/{name-variants,boundary-index,country-languages,language-resolver,gap-analyzer,transliteration-engine,normalize}.ts`;
  - `src/adapter/postgres.ts`, `src/adapter/nominatim.ts`;
  - `src/main.ts` (flag parsing, `run`, `main`, `formatSummary`; Tasks 14–15; this is what tests import);
  - `src/cli.ts` (the entry file: only the `#!` line and a call to `main()`; Task 14).
  The pool files `src/adapter/transliteration-pool.ts` and `src/adapter/transliteration-worker.ts` come later, in Task 17. Put each `*.test.ts` next to its source file.
- [ ] Confirm `npx tsdown`, `npm run typecheck` and `npx vitest run` all succeed on the empty scaffold before writing real code.

### Task 2. Gather real fixture data (Sections 3.1, 3.2)
- [ ] First check that Quebec's boundary relation (61549) on openstreetmap.org carries `default_language=fr`; Tasks 10, 11 and 16 test against it. If it doesn't: the hand-recorded JSON fixtures can still carry it (write it in by hand and say so in the fixture), but Tasks 10, 11 and 16 use real data. For those, pick another region whose boundary does carry `default_language` (check on openstreetmap.org first) and use that region's extract, main city and language in place of Quebec, Montreal and `fr`.
- [ ] Look up real features (openstreetmap.org or Overpass) and record their actual tags as JSON fixtures:
  - [ ] Montreal (`name`, `name:fr`, `name:en`, and Quebec's boundary `default_language`).
  - [ ] A feature tagged with both `name:sr-Cyrl` and `name:sr-Latn`.
  - [ ] A feature with only `name:sr-Cyrl` (no `name:sr-Latn`, no plain `name:sr`).
  - [ ] A feature with a bare Cyrillic `name:sr` (no suffix): the most common real-world case.
  - [ ] A feature with different `name:fr-FR` and `name:fr-CA` values (hand-construct if no real one turns up).
  - [ ] A feature with a mistagged script, e.g. a `name:zh` that is really Latin/pinyin (hand-construct if needed).
- [ ] Hand-construct four features for the Serbian, multilingual-region and direct-write tests (Tasks 5–8). Each gets a hand-built chain (Section 7.1), passed as the location `{ chain }` with no country code:
  - [ ] **`hu-sr-cyrillic`**: region `default_language=hu;sr`; no `name:*` tags; a Cyrillic `name` containing `ђ` or `ћ` (e.g. `Ђурђево`). Tier 1's `L` is `hu` (the first supported item), and there is no tagged `hu` variant, so only Tier 1's attempt (c) can find the source: `sr`, from the Cyrillic `name` (Section 3.2, the all-Cyrillic `sr` exception). No later tier could: there are no tags for Tiers 2 and 4, and Tier 3 can't place those letters (`detectLanguage` → `undefined` on 1.4.58; without them a Serbian Cyrillic name is detected as `ru`). Without attempt (c) the feature would be a whole-feature skip. Keep all three properties when building a variant: `sr` in a multilingual list with another *supported* language before it (with `sr` alone or first, attempt (b) would find the source instead), a Cyrillic `name`, and `ђ`/`ћ` in it.
  - [ ] **`hr-mixed`**: region `default_language=hr`; a Latin bare `name`; no `name:hr`; a Cyrillic bare `name:sr`. It gets a `name:hr` copy-back *and* the Serbian pair (`name:sr-Cyrl` backup, `name:sr` overwrite) in the same feature.
  - [ ] **`hu-sr-latin`**: region `default_language=hu;sr`; a Latin bare `name` that `detectLanguage` places as something other than `sr` (e.g. `Szeged` → `en` on 1.4.58); no `name:*` tags. The region is multilingual, so Tier 1's `L` is `hu` but its bare-`name` attempt (b) is not made, and neither is attempt (c), which needs a Cyrillic `name` (Section 3.2; `Szeged` is valid for `sr` on 1.4.58, so a wrongly made attempt (c) would succeed here and show up in the result): no `name:hu` copy-back, and the source comes from Tier 3 (detected, Latin-script). The `name` is Latin and the region multilingual, so Section 3.4 step 2 must not treat `name` as Serbian, and step 4 gives `sr` nothing for a detected Latin-script source: the feature gets no Serbian entry at all.
  - [ ] **`aoraki`**: region `default_language=mi;en`; `name=Aoraki`; no `name:*` tags. `mi` isn't one of the 52 and `validateLanguage('en', 'Aoraki')` is `true` on 1.4.58, yet the region is multilingual, so Tier 1 must not take the bare `name` as English (Section 3.2): no `name:en` copy-back, and no re-spelling as English for the five re-spelling targets. Its `en` comes only from Tier 3, as a guess.
- [ ] Hand-construct two features for the source rules (Sections 3.2, 3.5; Tasks 5, 6, 8), each with a hand-built location `{ chain, countryCode? }`:
  - [ ] **`copies`**: location `{ chain: [] }` (no region, no country code); a Latin `name` equal to `name:pl`, `name:fi` and `name:tr` (copies), no other tags. Tier 2 must not pick one of them. Use a name whose letters all three languages have and that `detectLanguage` places, e.g. `Brzeg` (→ `en` on 1.4.58).
  - [ ] **`russian-town`**: region `default_language=ru`; e.g. `name=Ярославль`, `name:ru=Ярославль`, `name:en=Yaroslavl`, `name:de=Jaroslawl`; no `name:fr`, `name:pl`. The Latin-script targets must be filled from `ru`, not from `en` or `de`.
- [ ] Save them under `test/fixtures/*.json`. Every later unit-test task draws on these fixtures instead of inventing new examples.
- [ ] Run `transliterate()` (with `spelling: 'established'`), `validateLanguage()` and `detectLanguage()` by hand on a few of them to sanity-check output quality before building on them.

## Phase 1 — Core Library (no database)

### Task 3. `core/normalize` and `core/name-variants` (Sections 3.1, 3.4, 6)
- [ ] `core/normalize`: `normalizeText` and `normalizeForComparison` (Section 6). Used throughout Phase 1. Every reader of `name`/`name:<tag>` values normalizes them as it reads them, before any check (Section 3, "Normalized on reading"); the simplest way is one helper that reads a feature's name tags already normalized, used by all of Tasks 3, 5 and 6. `findSerbianVariant` also normalizes each conversion (`toLatin`'s output) before checking it (Section 3.4).
- [ ] `resolveLanguageVariant(feature, baseLangCode)` (Section 3.1). Unit tests:
  - [ ] No `name:<code>*` tag at all → nothing.
  - [ ] Exactly one candidate, valid script → its value.
  - [ ] `sr-Cyrl` + `sr-Latn` → only the one passing `validateLanguage('sr', …)`.
  - [ ] Both candidates fail validation → nothing.
  - [ ] `fr-FR` + `fr-CA` with different values, no bare `name:fr` → the tie-break picks the one matching `name`.
  - [ ] Same, but neither matches `name` → alphabetical by full key.
  - [ ] A bare `name:<code>` next to suffixed variants → the bare one always wins.
  - [ ] `name:sr_Cyrl` (underscore) groups the same as `name:sr-Cyrl`.
  - [ ] `name:ca:x-translit` is never a candidate: the `:` stops the match, even though the key also contains a `-` further along.
  - [ ] `name:sr-Latn:x-translit` is never a candidate for `sr`: a hyphen, not a colon, follows `sr`, but the `:x-translit` part still rules it out.
  - [ ] `name:fr-CA:foo` is never a candidate: a `:` anywhere after the language part rules the key out.
  - [ ] A blank `name:fr` (empty or only whitespace) is never a candidate.
  - [ ] Case-insensitive code: `name:EN` is a candidate for `en`.
  - [ ] `name:en` and `name:EN`, both valid, different values, neither equal to `name` → `name:en` (the lowercase step comes before the alphabetical one).
  - [ ] `fr-FR` + `fr-CA` whose values both equal `name` (they differ only in case) → both survive the `name` step, and the alphabetical step (plain character-code order) picks `name:fr-CA`.
  - [ ] Values are normalized before they are checked: a `name:sr-Latn` holding a decomposed `Čačak` (`C` + U+030C + `ac` + U+030C + `ak`) → the NFC `Čačak`; one holding a decomposed `Montréal` (`e` + U+0301) → nothing, the same as its NFC form. On 1.4.58 the results alone can't show that normalizing came first: `validateLanguage` gives the same answer for both forms (1.4.57 accepted the decomposed `Montréal`). So the test file also wraps `validateLanguage` in a spy that calls the real function (`vi.mock('transliterate-any-to-any', …)` with `importOriginal`), and this test asserts that every text it was given during the test equals its own `normalizeText`.
- [ ] `findSerbianVariant(feature, extraCandidate?)` (Section 3.4), exported from `core/name-variants`. It breaks ties among Cyrillic candidates with the same function as `resolveLanguageVariant`'s item 5: write that function once and call it from both. Unit tests:
  - [ ] Only a bare Cyrillic `name:sr` → converted, `cyrillic` set.
  - [ ] Only a `name:sr-Cyrl` → converted, `cyrillic` set.
  - [ ] A bare Cyrillic `name:sr` and a `name:sr-Cyrl` with different Cyrillic text → the bare tag wins the tie-break, gets converted, and its value is what ends up in `cyrillic`, not `name:sr-Cyrl`'s. (What this means for the overwrite is Section 3.4 step 3, tested in Task 6.)
  - [ ] `name:SR` and `name:sr`, both Cyrillic, different text, neither equal to `name` → `name:sr` wins (lowercase preferred, as in `resolveLanguageVariant`).
  - [ ] Nothing `sr`-related and no `extraCandidate` → nothing.
  - [ ] A Cyrillic `extraCandidate` and no `name:sr*` tags → `extraCandidate` is converted and used.
  - [ ] A Latin `extraCandidate` and no `name:sr*` tags → used directly, no `cyrillic` field.
  - [ ] A Cyrillic `name:sr-Cyrl` tag and an `extraCandidate` → the tag wins (tags always take priority over `extraCandidate`).
  - [ ] Latin tags are never its candidates: `name:sr-Cyrl=Нови Сад` next to a valid `name:sr-Latn=Neoplanta` → `{ latin: 'Novi Sad', cyrillic: 'Нови Сад' }`, from the Cyrillic tag (the Latin value is deliberately a different name, so the test shows which tag was used). Tier 2 calls it in exactly this situation (Section 3.1, Serbian lookup 2).
  - [ ] An `extraCandidate` that is neither Latin nor Cyrillic Serbian → nothing.
  - [ ] Only `name:sr-Latn:x-translit`, no `extraCandidate` → never a candidate; nothing.
  - [ ] A blank `name:sr` is ignored.
  - [ ] A Cyrillic candidate whose conversion is not valid Serbian Latin is dropped: only `name:sr-Cyrl=София` (`toLatin` gives `Sofiя` on the installed version) → nothing. The same with `extraCandidate` `София` and no tags → nothing. `name:sr=София` next to `name:sr-Cyrl=Софија` → the valid one wins (`Sofija`, `cyrillic` `Софија`). Every `.latin` returned in this test file passes `validateLanguage('sr', …)` and equals its own `normalizeText`.
  - [ ] A conversion is normalized before it is checked (Section 3.4): a normalized value can give an unnormalized `toLatin` output. A hand-built `name:sr-Cyrl` = `ц` + U+030C + `а` (already NFC: Cyrillic has no precomposed `ц` with caron; `toLatin` gives `c` + U+030C + `a` on the installed version) → `latin` `ča`, with `č` as the single code point U+010D, and `cyrillic` the tag's value. `name:sr-Cyrl=Бео́град` (`о` + U+0301) → nothing: its conversion `Beógrad` fails `validateLanguage('sr', …)` on 1.4.58 (1.4.57 accepted the unnormalized `Beo` + U+0301 + `grad`). With the spy from the `resolveLanguageVariant` normalization test, assert that every text `validateLanguage` was given during the test equals its own `normalizeText`.
  - [ ] Only whole-Cyrillic text is converted: `name:sr=Бачка Топола / Topolya` alone → nothing (it is not `isCyrillicScript`, though `SerbianTransliteration.isCyrillic` says `true` on the installed version); the same text as `extraCandidate` → nothing.
- [ ] The script tests (Section 3.4, "Script tests"). Unit tests:
  - `isCyrillicScript`: `Нови Сад`, `Яя` → `true`; `Бачка Топола / Topolya`, `Sofiя`, `Montréal`, `123` and a blank string → `false`.
  - `hasLatinLetter`: `Montréal`, `Novi Sad`, `Đakovo`, `ʻŌmaʻo` (the ʻokina is a modifier letter, not a Latin one), `Sofiя` and `Бачка Топола / Topolya` → `true`; `Монреал`, `Яя`, `Αθήνα`, `123` and a blank string → `false`.
  - `hasCyrillicLetter`: `Яя`, `Монреал`, `Sofiя` → `true`; `Montréal`, `Αθήνα`, `123` and a blank string → `false`.
  - None of them calls `SerbianTransliteration.isCyrillic`: `Яя` (`isCyrillic` → `false` on the installed version) must give the results above.

### Task 4. `core/boundary-index` (Section 3.2 Tier 1; Section 7)
- [ ] A pure function over the chain (Section 7.1, built by Task 11's adapter) that returns the first non-blank `defaultLanguage`. No caching here: the adapter already caches each boundary's lookup. It returns the raw value only: it doesn't know the 52, and doesn't split, trim, lower-case or strip anything. Those jobs belong to Task 5 (Tier 1) and Task 6 (the Serbian region check).
- [ ] Unit tests:
  - [ ] Quebec in Canada (province `fr`, country `en`) → `fr`.
  - [ ] No boundary in the chain has `defaultLanguage` → nothing.
  - [ ] An empty chain (no Nominatim data, or no coordinates) → nothing, the same as a chain with no `defaultLanguage`.
  - [ ] A list with a suffix (`sr-Cyrl;en`) → returned exactly as written: not split, not stripped.
  - [ ] A blank `defaultLanguage` on the nearest boundary is skipped and the walk goes on (a later `fr` → `fr`). All blank → nothing.

### Task 5. `core/country-languages` and `core/language-resolver` (Section 3.2)
- [ ] `core/country-languages` (Section 3.2, "The country table"): a plain object from lower-case ISO 3166-1 alpha-2 code to language code, plus a lookup that trims and lower-cases its input and returns nothing for a missing, blank or unknown code.
  - Build the data once, by hand or with a one-off script kept in `scripts/`, from CLDR's `supplementalData.xml` (`territoryInfo`). The same data is in the `cldr-core` npm package as `supplemental/territoryInfo.json`, with the status in `_officialStatus`.
  - Apply the entry rule of Section 3.2. Ignore every status other than `official` and `de_facto_official`; in CLDR 49 the only other one is `official_regional`.
  - Put the CLDR version used in a comment at the top of the file. The data is part of the code; nothing is fetched at run time.
- [ ] Unit tests for the table:
  - every value is one of the 52, and every key is two lower-case letters;
  - `pl` → `pl`, `ru` → `ru`, `jp` → `ja`, `es` → `es` (Catalan is only `official_regional`), `us` → `en` (`de_facto_official`), `rs` → `sr` (`sr` and `sr_Latn` count as one), `me` → `sr` (`sr_Latn` only);
  - no entry for `be`, `ch`, `ca`, `fi` and `no` (several nationwide official languages; for Norway `nb`, `nn` and `no`);
  - the lookup accepts ` PL `, and returns nothing for `xx`, a blank string and `undefined`.
- [ ] `core/language-resolver`: the four-tier cascade of Section 3.2, exactly.
  - Inputs: the feature; the chain's raw `default_language` found by Task 4 (Task 8 hands it over; this module still checks the feature's own `default_language` first); the feature's `countryCode`.
  - Output: `{ language, text, sourceKind }`, with `sourceKind` one of `'regionBareName'`, `'countryBareName'`, `'detected'` and `'tag'` (Section 3.2), or nothing when all four tiers fail. It is a pure function with no counters: the caller counts each "nothing" as a whole-feature skip (Task 8 passes it on as a flag, Task 15 adds the flags up).
  - Points that are easy to get wrong:
    - Tier 1 tries only `L` (it is not a loop over the list), plus `sr` through attempt (c) when `sr` is a later item and `name` is `isCyrillicScript`. Attempt (c) comes only after `L`'s attempt (a), and its source's `language` is `sr`, not `L`.
    - In a multilingual region the bare `name` is tried only as Serbian: when `sr` is in the list (as `L`, attempt (b); later, attempt (c)) and `name` is `isCyrillicScript` (Task 3), through `findSerbianVariant(feature, name)`. Never as any other language, and never for a Latin or mixed-script `name`.
    - Export the region clean-up (`L`, the cleaned list, the single-language test) and the test for taking the bare `name` as Serbian (a `name`, `sr` in the list, and a single-language region or an `isCyrillicScript` `name`), and use them for Tier 1. Task 6 calls the same functions for Section 3.4 step 2, so the two can never disagree (Section 7).
    - The country fallback runs only when the region gives no `L`, and never gives `sourceKind: 'regionBareName'`; its bare-`name` success gives `'countryBareName'` instead. It tries the bare `name` only when no non-blank `default_language` was found at all; under a region whose languages are all unsupported it tries tagged variants only.
    - Tier 2 accepts exactly one matching tag, never more.
    - Tier 2 compares `name` with both Serbian spellings: the Latin value from `resolveLanguageVariant(feature, 'sr')`, and `findSerbianVariant(feature)`'s `.cyrillic`. It calls `findSerbianVariant` even when a Latin tag exists. `sr` counts once, and its text is always the Latin one (Section 3.1, Serbian lookup 2).
    - Tier 3 catches what `detectLanguage` throws.
- [ ] Unit tests, one per branch:
  - [ ] Tier 1 succeeds via `name:<L>`.
  - [ ] Tier 1 succeeds via the bare `name` (single-language region; no `name:<L>` tag; `name` validates for `L`).
  - [ ] Multilingual region: fixture `aoraki` (`mi;en`, `name=Aoraki`) → Tier 1's `L` is `en`, but the bare `name` is not tried; the result comes from Tier 3 (`en`, `sourceKind: 'detected'`). The same region with a `name:en=Aoraki` tag → Tier 1 succeeds via attempt (a), `sourceKind: 'tag'`. And `default_language=sr-Cyrl;sr-Latn` (one distinct code) counts as single-language: a Latin bare `name` valid for `sr`, no `name:sr*` tag → `{ language: 'sr', text: <the bare name>, sourceKind: 'regionBareName' }`. `default_language=fr;` (a blank item) is single-language too.
  - [ ] `sourceKind` follows the attempt that found the source: `'regionBareName'` only from Tier 1's bare-`name` attempt with a region `L`, or from attempt (c)'s `findSerbianVariant(feature, name)` call; `'countryBareName'` only from the bare-`name` attempt with a country `L`; `'detected'` only from Tier 3; `'tag'` from every other success (Tier 1's attempt (a), with a region or a country `L`; attempt (c)'s `resolveLanguageVariant(feature, 'sr')`; Tiers 2 and 4).
  - [ ] The region's `default_language` names a real language outside the 52, and there is no country code → falls through to Tier 2.
  - [ ] The region's `L` is supported but nothing validates → falls through to Tier 2, even when the country code maps to a language that would validate (the country never overrides a region that gave an `L`).
  - [ ] No `default_language` anywhere and no country code → falls through to Tier 2.
  - [ ] Country fallback: no `default_language` anywhere, `countryCode` `pl`, a Latin bare `name`, no `name:pl` → `{ language: 'pl', text: <the bare name>, sourceKind: 'countryBareName' }`. The same with a `name:pl` tag → its value is used, with `sourceKind: 'tag'`. The same with `countryCode` `be` (no table entry) → falls through to Tier 2.
  - [ ] Country fallback under a region whose languages are all unsupported (`default_language=xx`, and once `xx;yy`), `countryCode` `pl`:
    - with a `name:pl` tag → the country fallback is used through it (`language` `pl`, `sourceKind: 'tag'`), as with no `default_language` at all;
    - with a Latin bare `name` and no `name:pl` → Tier 1 finds nothing, even though `name` would validate for `pl`; the result comes from a later tier (not `pl` from the bare `name`);
    - with `countryCode` `rs` (→ `sr`) and a Cyrillic bare `name`, no `name:sr*` → `findSerbianVariant` is called without the extra candidate, so Tier 1 finds nothing. With a Cyrillic `name:sr` tag instead → Tier 1 resolves `sr` from that tag.
  - [ ] Country fallback with `countryCode` `rs` (→ `sr`), no `default_language` anywhere, and a Cyrillic bare `name` → `findSerbianVariant(feature, name)` is called; its `.latin` value is the text; `language` is `sr`; `sourceKind` is `'countryBareName'`.
  - [ ] Tier 2 finds a single match.
  - [ ] Tier 2 finds several matches → nothing from Tier 2. Fixture `copies` → the result does *not* come from Tier 2 and is not `fi`: it comes from Tier 3, with `sourceKind: 'detected'` and the bare `name` as text.
  - [ ] Tier 3: no region, no country, `name=Москва` and a non-matching `name:en=Moscow` → `{ language: <what detectLanguage returns: ru>, text: 'Москва', sourceKind: 'detected' }`; `name:en` is not used (Tier 4 is never reached). This guards the deliberate tier order (Section 3.2).
  - [ ] Tier 3 finds nothing when `detectLanguage` returns `undefined` (a `name` with no letters, e.g. `123`) or throws (mixed scripts, e.g. `Иван Ivan`); no error escapes. With a `name:de` tag on the same feature, Tier 4 then resolves `de`.
  - [ ] Tier 4 picks the first (shallowest) language in list order that validates (a feature with no `name`).
  - [ ] The Tier 4 list holds exactly the keys of the library's `languages` object, each once (52 today, `tg` included). If a library update adds a language, this test fails, instead of the tool silently ignoring the new language.
  - [ ] Nothing validates anywhere → nothing.
  - [ ] Fixture `hu-sr-cyrillic` → `{ language: 'sr', text: 'Đurđevo', sourceKind: 'regionBareName' }`, from Tier 1's attempt (c): `L` is `hu`, with no tagged variant, and the Cyrillic `name` is taken as Serbian because `sr` is in the list (Section 3.2). No other tier would find a source: there are no tags, and Tier 3 can't place `ђ`/`ћ` (on 1.4.58, `detectLanguage('Ђурђево')` is `undefined`, while `detectLanguage('Нови Сад')` is `ru`). The same feature with region `default_language=hu` (no `sr`) → nothing, a whole-feature skip.
  - [ ] The returned text is NFC-normalized and trimmed.
  - [ ] Normalization comes before the language checks: region `default_language=pl`, `name='Montre\u0301al'` (decomposed) → the same result as `name='Montréal'` (neither may be selected as Polish). The same for a decomposed `name:pl` tag (Tier 1 (a), Tier 2, Tier 4). On 1.4.58 the results alone can't show the order: `validateLanguage` and `detectLanguage` give the same answer for both forms (1.4.57's `validateLanguage('pl', …)` accepted the decomposed one). So spy on both, as in Task 3, and assert that every text they were given during these cases equals its own `normalizeText`.
  - [ ] Tier 2: a Cyrillic `name` equal to a Cyrillic-only `name:sr` → `sr` matches, by comparing against `findSerbianVariant`'s `.cyrillic`, not `.latin`.
  - [ ] Tier 2: adding a correct Latin tag keeps the source Serbian (Section 3.1, Serbian lookup 2).
    - No region, no country code, `name=Нови Сад`, `name:sr-Cyrl=Нови Сад` → `{ language: 'sr', text: 'Novi Sad', sourceKind: 'tag' }`. Add `name:sr-Latn=Novi Sad`, and the result is exactly the same, not Tier 3's `ru`. (Compared only with the Latin tag, Tier 2 would miss the match, and `de` and `pl` would get `Nowi Sad` on 1.4.58.) The same with region `default_language=hu`: Tier 1 finds nothing there (the Cyrillic `name` fails `validateLanguage('hu', …)`, and `sr` isn't in the list). With region `default_language=hu;sr`, Tier 1's attempt (c) finds `sr`, `Novi Sad` before Tier 2 is reached: `sourceKind` `'regionBareName'` with only the Cyrillic tag (through `findSerbianVariant`), `'tag'` once the Latin tag is there (through `resolveLanguageVariant`).
    - The text is the Latin tag's value when there is one: `name:sr-Latn=Neoplanta` instead → `sr`, text `Neoplanta`.
    - With both tags and `name=Novi Sad` → `sr` as well, through the Latin spelling. With only `name:sr-Cyrl=Нови Сад` and `name=Novi Sad` → not `sr`: no converted value is compared, so Tier 2 finds nothing, and the result is Tier 3's `en` (on 1.4.58).
  - [ ] Tier 4: no `name`, nothing else validates, and the only usable value is a Cyrillic-only `name:sr` → `sr` is selected via `findSerbianVariant`.
  - [ ] Tier 1's bare-`name` attempt: `default_language=sr`, no `name:sr*` tag, a Cyrillic `name` → `findSerbianVariant(feature, name)` is called and its result used.
  - [ ] A `boundary=administrative` feature with its own `default_language` → uses its own value directly; the chain value is never consulted.
  - [ ] The feature's own `default_language` has a suffix (`sr-Cyrl`) → reduced to `sr`, as for a parent boundary.
  - [ ] `default_language=sr-Cyrl`, a Latin bare `name` valid for `sr`, no `name:sr*` tag → `L` is `sr` (suffix stripped), single-language, so the result is `{ language: 'sr', text: <the bare name>, sourceKind: 'regionBareName' }`. (Task 4's chain carries the raw text; the parsing happens here.)
  - [ ] `default_language=sr-Cyrl;en`, the same Latin bare `name`, a `name:en` tag with a different value, no `name:sr*` tag → `L` is `sr`, but the region is multilingual, so Tier 1 finds nothing (it never tries the bare `name`, and never tries `en`); the result comes from a later tier, so `sourceKind` is not `'regionBareName'`.
  - [ ] The all-Cyrillic `sr` exception (Section 3.2, Tier 1). Region `default_language=sr;hu`, `name=Нови Сад`, no tags → `{ language: 'sr', text: 'Novi Sad', sourceKind: 'regionBareName' }`, not Tier 3's `ru`. The same with `name=Зрењанин` → `sr`, `Zrenjanin` (Tier 3 would say `mk`), and with region `sr-Cyrl;en`.
    - It doesn't need `L` to be `sr`: region `hu;sr` gives the same results, through attempt (c).
    - `L`'s own tags still come first: region `hu;sr`, `name=Нови Сад`, `name:hu=Újvidék` → `{ language: 'hu', text: 'Újvidék', sourceKind: 'tag' }` (attempt (a)). The same tags in region `sr;hu` → `sr`, `Novi Sad` (there `L` is `sr`).
    - It needs a valid conversion: region `sr;hu`, and once `hu;sr`, with `name=София` (`toLatin` gives `Sofiя`) → Tier 1 finds nothing, and the result is Tier 3's `ru`.
    - It needs a fully Cyrillic `name`: region `sr;hu`, and once `hu;sr`, with `name=Бачка Топола / Topolya` → no source from any tier. Fixture `hu-sr-latin` (a Latin `name`, `Szeged`, valid for `sr` on 1.4.58) → not `sr`: Tier 1 finds nothing, and the result is Tier 3's `en`, `sourceKind: 'detected'`.
  - [ ] `default_language=xx;en` (`xx` isn't one of the 52) and a `name:en` tag → `L` is `en`: `{ language: 'en', text: <the name:en value>, sourceKind: 'tag' }`.
  - [ ] `default_language=" FR ;en"` and a `name:fr` tag → `fr`.
  - [ ] No `name` at all, only `name:fr`, region `default_language=fr` → Tier 1 succeeds via `name:fr`. The same feature with `name:de` instead of `name:fr` → no error is raised; Tier 1's bare-`name` attempt and all of Tiers 2 and 3 find nothing (there is no bare name); Tier 4 resolves `de`.
  - [ ] `default_language=sr`, no `name`, a Cyrillic `name:sr` → Tier 1 still resolves `sr`: `findSerbianVariant` runs without its extra candidate and finds the tag.
  - [ ] `name=London`, `name:EN=London`, no region information → Tier 2 resolves `en` (case-insensitive code).
  - [ ] A blank `name` behaves exactly like no `name`.
  - [ ] A blank own `default_language` counts as not set → Tier 1 uses the chain value, as for a feature without the tag.

### Task 6. `core/gap-analyzer` (Sections 3.2–3.5)
- [ ] Contract:
  - It produces plain data and queues nothing. For one feature it returns fills and direct writes in the Section 7.1 shapes (Task 8 collects them; Task 7's engine queues them).
  - It decides every final key (`name:<lang>`, `name:<lang>:x-translit`, `name:sr`, `name:sr-Cyrl`, `name:sr-Latn:x-translit`), so it takes `prefixed` and `targetLangs` as options. Neither the engine (Task 7) nor the write function (Task 13) ever needs to know the `--prefixed` rules.
  - `countsFor` on every direct write: the write's own language for a copy-back; the target language for an as-is copy; `sr` for `name:sr` and `name:sr-Latn:x-translit`; `null` for the `name:sr-Cyrl` backup.
- [ ] Implement its five jobs (Section 7, `core/gap-analyzer`):
  - **Missing targets** for the 51 non-`sr` languages, only when Task 5 found a primary source (Section 3.3). `sr` is never part of this loop.
  - **Section 3.4's decision**: all four steps, both write modes, and step 3's "nothing may be lost" check.
    - Steps 1–3 run whether or not Task 5 found a source; only step 4 needs Task 5's result, and it produces no fill without one.
    - List the guarded `name:sr-Cyrl` backup *before* the unguarded `name:sr` overwrite. The engine also enforces that order (Task 7), so listing them in order is a second safeguard, not the only one.
    - Step 4's output is an ordinary guarded fill (Section 3.3), or nothing in its two special cases (a detected Latin-script source; an `sr` source that was not detected). It is never a direct write. Its source is always the primary source, never the map.
    - The region check (step 2): use the feature's own `default_language` if it is a `boundary=administrative` with a non-blank one; otherwise use the chain value that `planFeature` computed once and also passed to Task 5. Never call `core/boundary-index` from here. Clean the value and decide whether to pass the bare `name` with the functions Task 5 exports for this, the ones Tier 1 uses, never with a copy of the rule: a Cyrillic `name` wherever `sr` stands in the list, never a Latin `name` in a multilingual region (Section 3.4 step 2).
    - Step 1 also stops for any `name:sr*` candidate with a Latin letter that fails `validateLanguage('sr', …)` (`hasLatinLetter`, Task 3). Step 2's Cyrillic test for `name` is `isCyrillicScript`, and step 3's "nothing may be lost" check uses `hasCyrillicLetter`. Never use `SerbianTransliteration.isCyrillic` for any of these.
  - **The copy-back** (Section 3.2), when `sourceKind` is `'regionBareName'`, the source's language (not the region's `L`) isn't `sr`, and the feature has no `name:<L>:x-translit` marker: a guarded direct write holding the primary source's text, gated by `--target-langs` like any other target.
  - **The per-script map** (Section 3.5): the primary source always wins its own script; for every other *non-Latin* script, the first present language in Tier 4 order wins (marker-only presence excluded). No Latin-script language is ever added from a tag, Serbian included.
  - **Detected-source rules** (Section 3.3, "Detected source language"; Section 3.4 step 4), with a `RESPELLING_LATIN_TARGETS` constant. The detected language itself is never a fill target. When it is Latin-script and not in `RESPELLING_LATIN_TARGETS`, it gets a guarded as-is copy of the source text, `countsFor` itself, gated by `--target-langs` and skipped when present (resolved value or marker), like any target. When it is one of the five (a detected `sr` included) or non-Latin-script, it gets nothing. Under a detected Latin-script source the five get nothing at all, neither a fill nor a direct write (for `sr`, step 4 produces nothing). When the primary source's language is `sr` and was not detected (the country fallback), step 4 produces nothing too.
  - **Country-source rule** (Section 3.3, "Country source language"), in the same job: when `sourceKind` is `'countryBareName'` and the language is Latin-script and not in `RESPELLING_LATIN_TARGETS`, the language gets a guarded as-is copy of the source text, `countsFor` itself, gated by `--target-langs` and skipped when present (resolved value or marker). For a country language in the five, or a non-Latin-script one, nothing.
- [ ] Unit tests:
  - [ ] Each Section 3.4 outcome is covered:
    - (a) already correct through an existing valid tag → nothing written;
    - (b) already done through `name:sr-Latn:x-translit` → nothing written, with `--prefixed` on and off;
    - (c) a Cyrillic `name:sr*` tag → converted and written, overwriting any existing wrong-script `name:sr`;
    - (d) a Cyrillic bare `name`, with `sr` first in the region's list and with `sr` listed but not first → converted and written (no `name:sr*` tag involved);
    - (e) a Latin bare `name`, region `default_language=sr` (single-language) → written as-is (no `name:sr*` tag involved; this is not "already correct", since no `name:sr` existed);
    - (f) a Latin bare `name` with `hu;sr`, and with `sr;hu` → *not* written to `name:sr` by steps 2–3 (a multilingual region); step 4 decides `sr` instead;
    - (g) the step-4 fallback: an ordinary fill for the normal `(fromLanguage, 'sr')` bucket, guarded like any other target, not on the direct-write queue, and produced only when Task 5 found a primary source;
    - (h) a whole-feature skip gets nothing from this section: whenever Task 5 finds nothing, steps 1–3 produce nothing either (Section 3.4). The bilingual-`name` test and the tag-only `София` test below are such cases (the bare-`name` `София` test is not: Tier 3 gives it a source); Task 8 checks it across all fixtures.
  - [ ] A language with no `name:*` variant at all → missing.
  - [ ] The primary source's own language is never missing, though it has no marker.
  - [ ] A language present per `resolveLanguageVariant` → not missing.
  - [ ] A `boundary=administrative` feature carrying `default_language=sr` itself → step 2's region check finds `sr` from the feature's own tag, without calling `core/boundary-index`.
  - [ ] An ordinary feature whose chain value lists `sr` after another supported language (e.g. `hu;sr`) → the check finds `sr` and knows the region is multilingual, using the same chain value Task 5 got, without a second `core/boundary-index` call.
  - [ ] A `boundary=administrative` feature whose own `default_language` is blank → it counts as not set; the chain value is used.
  - [ ] Region value `hu; SR` → the check still finds `sr` (the same trimming and lower-casing as Tier 1).
  - [ ] A correct Latin `name:sr` → nothing for `sr`.
  - [ ] An existing Cyrillic `name:sr` and no `name:sr-Cyrl` → overwritten with the Latin conversion; the original is preserved in `name:sr-Cyrl`.
  - [ ] An existing `name:sr-Latn:x-translit` → nothing for `sr`, even if a Serbian source would otherwise need converting, with `--prefixed` on and off.
  - [ ] `--target-langs` without `sr` → no Serbian write or fill of any kind for any feature, even one that needs a Serbian fix (no `name:sr-Cyrl` backup either).
  - [ ] Primary source Cyrillic `ru` (region `default_language=ru`, a `name:ru` tag) plus a Cyrillic-only bare `name:sr` → the `fr` fill is sourced from `ru`, not from `sr`'s Latin conversion, with or without `--target-langs fr`.
  - [ ] `--target-langs` restricted to a subset → only that subset are targets; a source from a language outside the subset is still used normally.
  - [ ] Fixture `hu-sr-cyrillic` (Task 5's source: `sr`, `Đurđevo`, from Tier 1's attempt (c), `sourceKind` `'regionBareName'`) → steps 1–3 produce a guarded `name:sr-Cyrl` (the Cyrillic original) and an unguarded `name:sr` holding `Đurđevo`, the same value as the primary source; step 4 produces nothing (step 2 found a value). Every other target is a fill from `sr` with the text `Đurđevo`: the region's own `hu`, the other Latin-script languages, and the non-Latin ones too (there are no tags, so the map has nothing else). No copy-back: the source's language is `sr`, although `sourceKind` is `'regionBareName'` and the region's `L` is `hu`. With `--target-langs hu,de` → no Serbian entry at all, yet `hu` and `de` are still filled from `sr` (`--target-langs` never limits sources).
  - [ ] The same feature with region `default_language=hu` (no `sr`) and no `name:sr*` tag → steps 1–3 find nothing and there is no primary source → no `name:sr` write at all (step 4 has nothing to fall back to), and no other entry either.
  - [ ] Fixture `hu-sr-latin` → the region is multilingual, so Tier 1 does not use the bare `name` and the source is Tier 3's detected Latin-script language. No `name:hu` copy-back. Step 2 doesn't pass the Latin `name` (multilingual region, `name` isn't Cyrillic), so steps 2–3 write nothing to `name:sr`, `name:sr-Cyrl` or `name:sr-Latn:x-translit`. Step 4 produces nothing either (detected Latin-script source): no Serbian entry of any kind and no `(…, 'sr')` fill; `az`, `lt`, `lv` and `sq` get nothing too. The only direct write is the detected language's own as-is copy (`name:en`, on 1.4.58), and every fill, `hu`'s included, has `fromLanguage` `en`.
  - [ ] Fixture `aoraki` → the five re-spelling targets get nothing, neither fills from `en` nor copies of `Aoraki`: that is what shows the bare `name` was not taken as English (as English, they would be filled from `en`). `name:en` gets `Aoraki` only as the detected language's own as-is copy (Section 3.3), which has the same shape as a copy-back would; `sourceKind` is `'detected'` (Task 5), so no copy-back is produced besides it (exactly one `name:en` entry).
  - [ ] The `sr` fallback fill takes the primary source: primary Cyrillic `ru` (region `default_language=ru`, a `name:ru` tag), a Latin `name:en`, no `name:sr*` tag → step 4 gives an ordinary fill `fromLanguage` `ru`, `text` = the `name:ru` value, key `name:sr`, not one from `en`. In the same result, a Latin-script target such as `fr` is sourced from `ru` too (the map has no Latin entry from `name:en`).
  - [ ] A Latin bare `name` valid for `sr` with region `default_language=sr` → Tier 1 gives `sr` from the bare `name`, and steps 2–3 write it as-is: one unguarded `name:sr` entry, no `name:sr-Cyrl` entry (there is no Cyrillic original), no `(…, 'sr')` fill and no copy-back. The same `name` with `sr;hu` (`sr` first, but multilingual) → no step-2 write; Tier 1 finds nothing (no `name:sr*` tag), and `sr` gets whatever step 4 gives for the later tier's source.
  - [ ] Region `default_language=rue;sr` (`rue` isn't one of the 52) and a Latin bare `name` → multilingual (unsupported codes count), so `name` is not passed, as for `sr;hu`.
  - [ ] Step 3 normalizes what it writes: with region `sr`, a Latin bare `name` with spaces around it gives a `name:sr` value without them; a Cyrillic bare `name:sr` with spaces around it gives a `name:sr-Cyrl` backup and a `name:sr` value without them.
  - [ ] Region `default_language=hu;sr`, a Latin bare `name`, and a Cyrillic `name:sr` tag → a real Serbian tag is used whatever the region's list: converted and written (guarded `name:sr-Cyrl` backup, unguarded `name:sr` overwrite).
  - [ ] Nothing may be lost (Section 3.4 step 3), without `--prefixed`: a Cyrillic bare `name:sr` = X next to a `name:sr-Cyrl` = Y with different text → no entry at all for `sr` (neither the guarded `name:sr-Cyrl` write nor the unguarded `name:sr` write) and no `(…, 'sr')` fill; X and Y both stay. The same result when `name:sr-Cyrl` is present but blank, and when X and Y differ only in letter case.
  - [ ] The same feature, but `name:sr-Cyrl` holds exactly the same text as `name:sr` → both entries as usual.
  - [ ] A Cyrillic bare `name:sr` = X and no `name:sr-Cyrl` at all → both entries; the guarded `name:sr-Cyrl` entry carries X. A `name:sr-Cyrl` = Y and no `name:sr` at all → both entries.
  - [ ] A blank `name:sr` next to a Cyrillic `name:sr-Cyrl` = Y → both entries: the guarded `name:sr-Cyrl` (it will change no row) and the unguarded `name:sr` holding Y's Latin conversion (which replaces the blank tag).
  - [ ] A `name:sr` in a script that is neither Latin nor Cyrillic (e.g. Greek) next to a Cyrillic `name:sr-Cyrl` = Y → both entries; the Greek value is replaced with no backup anywhere.
  - [ ] With `--prefixed`, the X/Y feature produces only the guarded `name:sr-Latn:x-translit` entry (no check: `name:sr` is never touched).
  - [ ] A Latin spelling the library rejects is protected (Section 3.4 step 1): `name:sr=Montréal` next to `name:sr-Cyrl=Монреал` (on 1.4.58 `validateLanguage('sr', 'Montréal')` is `false`) → no Serbian entry at all, with and without `--prefixed`; `Montréal` is never replaced by `Monreal`. The same for `name:sr=ʻŌmaʻo` next to a Cyrillic `name:sr-Cyrl`: the ʻokina is a modifier letter, not a Latin one, so a test that required every letter to be Latin would leave it exposed.
  - [ ] Mixed values are left untouched (Section 3.4 step 1): `name:sr=Бачка Топола / Topolya` alone, and once `name:sr=Sofiя` next to `name:sr-Cyrl=Софија` → no Serbian entry at all (no direct write, no `(…, 'sr')` fill), with and without `--prefixed`.
  - [ ] Non-Serbian Cyrillic is protected (Section 3.4 step 3): `name:sr=Яя` next to `name:sr-Cyrl=Јаја`, without `--prefixed` → no Serbian entry at all; `Яя` is never overwritten by `Jaja` (`SerbianTransliteration.isCyrillic('Яя')` is `false` on the installed version, which is why the check must use `hasCyrillicLetter`). With `--prefixed` → only the guarded `name:sr-Latn:x-translit` = `Jaja`.
  - [ ] No `kept` at all (Section 3.4 step 3): region `default_language=sr`, `name=Beograd`, `name:sr=Яя`, no `name:sr-Cyrl`. Step 2 finds `Beograd`, with no `cyrillic` field, so nothing would hold `Яя` afterwards. Without `--prefixed` → no Serbian entry at all (no backup, no overwrite, no `(…, 'sr')` fill), and nothing throws: the check must not read the missing value. With `--prefixed` → only the guarded `name:sr-Latn:x-translit` = `Beograd`.
  - [ ] A bilingual `name` is not converted (Section 3.4 step 2): region `default_language=hu;sr`, `name=Бачка Топола / Topolya`, no `name:sr*` tag → no `name:sr-Cyrl` and no unguarded `name:sr` entry. Here there is no primary source either (`detectLanguage` throws on mixed scripts on 1.4.58), so `sr` gets nothing at all. The same `name` in region `default_language=sr` (single-language) → no step-3 entry either (`findSerbianVariant` rejects it), and no written value contains the Cyrillic half.
  - [ ] No mixed-script output, tag only: only `name:sr-Cyrl=София`, no `name`, no region → no Serbian direct write, no `(…, 'sr')` fill and no primary source (`toLatin` gives `Sofiя`, which fails validation, so `sr` is never the source). With `--prefixed`, no `name:sr-Latn:x-translit` marker either (it would mark the broken value as done). No value anywhere contains `Sofiя`.
  - [ ] No mixed-script output, bare name: region `default_language=sr`, a bare `name=София`, no tags → no Serbian direct write (step 2's conversion `Sofiя` is rejected), and Tier 3 detects `ru` (on 1.4.58), so step 4 gives an ordinary `(ru, sr)` fill of `София`, key `name:sr` (`name:sr-Latn:x-translit` under `--prefixed`). Hand it to a Task 7 engine with the real `transliterate` and a fake `write`: the value written is `Sofija` (on 1.4.58). No value anywhere contains `Sofiя`.
  - [ ] `sr` is never in the general missing-language loop, whatever `--target-langs` says.
  - [ ] A `name:ca:x-translit` marker and no `name:ca` → `ca` counts as present, though `resolveLanguageVariant` returns nothing for it.
  - [ ] The primary source and a same-script tag earlier in Tier 4 order → the primary source still wins its own script.
  - [ ] Two non-Latin tags in one script, neither of them the primary (primary `en`, tags `name:ar` and `name:fa`) → the earlier one in Tier 4 order wins that script (`fa`, so `ur` is filled from `fa`).
  - [ ] Latin never comes from a tag: fixture `russian-town` (primary `ru`, Latin exonyms `name:en` and `name:de`) → every missing Latin-script target (`fr`, `pl`, `cs`, …) has `fromLanguage` `ru` and the `name:ru` text; none comes from `en` or `de`.
  - [ ] An Arabic-script primary with `name:ru` present → Cyrillic targets (`uk`, `bg`, …) are filled from `ru`; Latin targets from the Arabic-script primary.
  - [ ] A language present only through a marker is not in the map and doesn't win its script.
  - [ ] A Latin `name:sr` (or a Cyrillic one that Section 3.4 converts) with a non-Latin primary → `sr` is never in the map; Latin targets are filled from the primary.
  - [ ] Detected Latin-script source (`sourceKind: 'detected'`, `language` `es`, text `Kraków`, which is what `detectLanguage` really gives on 1.4.58; `transliterate('Kraków', { from: 'es', to: 'lt', spelling: 'established' })` would give `Krakov`, while from Polish, the name's real language, it gives `Krakuv`), no `--target-langs`:
    - `az`, `lt`, `lv`, `sq` and `sr` get nothing, with and without `--prefixed`: no fill (`sr`'s step-4 fill included) and no direct write (none keyed `name:<lang>`, `name:<lang>:x-translit` or `name:sr-Latn:x-translit` for them);
    - every other target except `es` (the other Latin-script ones, `fr`, `pl`, `de`, …, and the non-Latin ones, `ru`, `ja`, …) is an ordinary fill with `fromLanguage` `es`;
    - `es` itself has no fill, but gets a guarded direct write of `Kraków` as-is, `countsFor` `es`, key `name:es` (`name:es:x-translit` under `--prefixed`): exactly one `name:es` entry, since a detected source never gets a copy-back. It is the feature's only direct write;
    - with `--target-langs fr,lt`: only `fr` gets an entry, a fill; `lt` gets nothing, and `es` gets no as-is copy (it is gated by `--target-langs` like any target);
    - with a `name:es=Cracovia` tag (present, different from `name`, so Tier 2 doesn't match it), or with only the marker `name:es:x-translit`: no `es` entry of any kind.
  - [ ] Detected Latin-script source that is itself one of the five (`sourceKind: 'detected'`, `language` `lt`, text `Klaipėda`, which `detectLanguage` really gives as `lt` on 1.4.58) → no `name:lt` entry of any kind: `lt` is the source, so it has no fill, and as one of the five it gets no as-is copy (Section 3.3). `az`, `lv`, `sq` and `sr` get nothing either (`lt` → `lv` would give `Klaipēda`), so the feature has no direct write at all; every other target is a fill from `lt`.
  - [ ] `RESPELLING_LATIN_TARGETS` follows the library: for a Latin-script `from` outside the list (e.g. `pl`), the Latin-script targets `to` other than `from` for which `spellingAffects({ from, to })` is `false` are exactly `az`, `lt`, `lv`, `sq` and `sr`. Leave `from` itself out: `spellingAffects` is `false` when `from` equals `to` (on 1.4.58 the raw set for `pl` is `az, sr, lt, lv, pl, sq`).
  - [ ] Detected non-Latin source (`sourceKind: 'detected'`, `language` `ru`, text `Москва`) → every target except `ru`, Latin-script ones included, is an ordinary fill from `ru`; there are no as-is copies, and no `name:ru` entry of any kind (a non-Latin-script detected language gets nothing).
  - [ ] Primary source `sr` from the country fallback (`countryCode` `rs`, no region `default_language`, a Cyrillic bare `name`, no `name:sr*`) → step 2 doesn't pass `name` (`sr` is in no region list), and step 4 produces nothing (no `(sr, sr)` fill, no `name:sr` write). The other targets are filled from `sr` (the Latin conversion).
  - [ ] Detected `sr` (`sourceKind: 'detected'`, `language` `sr`, text `Đakovo`, a Croatian name that `detectLanguage` really gives as `sr` on 1.4.58) → no `sr` entry of any kind, with and without `--prefixed`: step 4 produces neither a `(…, 'sr')` fill nor a direct write (`name:sr`, `name:sr-Latn:x-translit`), and the detected-language rule adds none (no `name:sr:x-translit` either), since `sr` is one of the five. `az`, `lt`, `lv` and `sq` get nothing too, and every other target (`hr` included) is a fill from `sr`.
  - [ ] Country source from the bare `name` (`sourceKind: 'countryBareName'`, `language` `pl`, text `Brzeg`), no `--target-langs`:
    - `pl` has no fill, but gets a guarded direct write of `Brzeg` as-is, `countsFor` `pl`, key `name:pl` (`name:pl:x-translit` under `--prefixed`): exactly one `name:pl` entry (a country source never gets a copy-back);
    - every other target, `az`, `lt`, `lv`, `sq` and `sr` included, is an ordinary fill from `pl` (the source counts as known, so unlike under a detected source the five are filled);
    - with `--target-langs fr`, or with the marker `name:pl:x-translit` (Tier 1's attempt (a) never sees a marker, so the source still comes from the bare `name`): no `pl` entry of any kind.
  - [ ] Country source in the five (`sourceKind: 'countryBareName'`, `language` `lt`, a Latin text valid for `lt`) → no `name:lt` entry of any kind; `az`, `lv`, `sq` and `sr` are ordinary fills from `lt`. The same for a non-Latin-script country source (`language` `ru`, text `Москва`) → no `name:ru` entry.
  - [ ] The same language with `sourceKind: 'tag'` (e.g. `pl` from Tier 4's `name:pl` tag, which is then present) → no `pl` entry.
  - [ ] A script with no present representative → every target in it is filled from the primary source.
  - [ ] `sourceKind: 'regionBareName'`, language `fr`, no `--prefixed` → a `name:fr` direct write holding the primary source's text unchanged (not transliterated). That text is the bare `name` after `normalizeText` (Section 3.2): a bare `name` with surrounding spaces gives a `name:fr` value without them.
  - [ ] The same with `--prefixed` → key `name:fr:x-translit`.
  - [ ] `sourceKind: 'regionBareName'`, but the language is excluded by `--target-langs` → no copy-back.
  - [ ] `sourceKind: 'tag'` (a real `name:<L>` tag was the source) → no copy-back.
  - [ ] `sourceKind: 'regionBareName'` with language `sr` → no copy-back here (Section 3.4 covers this case).
  - [ ] Prefixed, then plain: a feature in a region `fr` with a bare `name` and no `name:fr`. Plan it with `--prefixed` → a `name:fr:x-translit` copy-back. Add that key to the feature's tags (as the run would have written it) and plan it again without `--prefixed` → no `name:fr` copy-back (the marker means `fr` is filled), and `fr` is no fill target either.
  - [ ] Fixture `hr-mixed` → the direct writes are a guarded `name:hr` copy-back, a guarded `name:sr-Cyrl` backup and an unguarded `name:sr` overwrite (backup listed before overwrite), and none of them appears among the fills. (Task 7 checks how they become statements.)
  - [ ] Every direct write carries the right `countsFor` (the contract above).
  - [ ] Keys: with `--prefixed`, a `ca` fill is keyed `name:ca:x-translit`, while a step-4 `sr` fill is keyed `name:sr-Latn:x-translit` (not `name:sr:x-translit`). Without `--prefixed`: `name:ca` and `name:sr`.

### Task 7. `core/transliteration-engine` (Sections 3.3, 7.1)
- [ ] Build the engine as a factory that receives everything from outside: the batch size, a `transliterate(texts, { from, to, spelling })` function, a `write(batch)` function and a `warn(message)` function (Section 7.1). It never imports `pg` and knows nothing about worker threads. Task 15 passes in the real functions; the unit tests below pass fakes. The module also exports `TransliteratorUnavailableError` (Section 7.1), which the fakes below and Task 17's pool reject with.
- [ ] Its API (Section 7.1, "What the engine offers `cli`"):
  - one async call that accepts a feature's `planFeature` result (it ignores `noPrimarySource`);
  - a flush-everything call, used by Task 15;
  - accessors for the per-language totals and the skip counts (validation; empty result; transliteration errors, in total and per language pair).
- [ ] Its behaviour is everything Section 3.3 assigns to the engine:
  - `normalizeText` on each fill's text;
  - the `validateLanguage` check, once per fill when it is handed in: never deferred to flush time and never repeated there, each failure counted as a validation skip;
  - the buckets, including the ordinary `(fromLanguage, 'sr')` entries from Section 3.4 step 4;
  - the direct-write queue. All of one feature's direct writes are added together, and the size thresholds are checked only after all of them are in;
  - the two size triggers: a bucket, and the direct-write queue, each flush when they reach `--batch-size` entries. The every-N-features flush is not the engine's: Task 15 calls flush-everything for it;
  - one `transliterate()` call per bucket (calls may overlap), every call passing `spelling: 'established'`, including the single-text calls of a retry;
  - the result checks; the one-text-at-a-time retry of a failed batch; the transliteration-error skips, counted per language pair; their reports through `warn`, at most 10 lines per pair; and `TransliteratorUnavailableError`, the one failure that is never retried or skipped;
  - blank results dropped and counted, with no `write` call when nothing is left;
  - direct writes grouped by `(key, guarded)` and never sent through `transliterate()`;
  - the write order, with strictly one `write` call at a time;
  - each returned row count credited to the bucket's `toLanguage`, or the group's `countsFor` (nothing when that is `null`).
- [ ] Unit tests:
  - [ ] Entries are grouped correctly by `(from, to)`.
  - [ ] A bucket flushes by itself the instant it reaches `--batch-size` entries. Test this with synthetic feature results in isolation: in the full pipeline, a bucket can only reach the threshold exactly when the every-N-features flush is due (the next test).
  - [ ] The coinciding case (Section 3.3): with `--batch-size` 3, hand the engine three feature results one after another, each adding one fill to the same pair → the bucket flushes itself when the third arrives (one `transliterate()` and one `write` call). A following flush-everything makes no further `transliterate()` or `write` call for that pair, and the language's total is not counted twice.
  - [ ] Flush-everything drains every remaining bucket and the direct-write queue, whatever their size, and finishes only after the last `write` has completed (test with a fake `write` that finishes late).
  - [ ] A flush calls the injected `transliterate()` exactly once per bucket, for the whole batch, with `{ from, to, spelling: 'established' }`, and pairs `results[i]` with `targets[i]` by index. (Only after a failure does it call again, one text at a time.)
  - [ ] A fake `transliterate` that returns an empty (or whitespace-only) string for one entry → that entry is not written and is counted as an empty-result skip; the bucket's other entries are written. All entries empty → no `write` call for that bucket.
  - [ ] A fake `transliterate` that fails for the whole batch (once by throwing, once by returning fewer results than texts, once by returning more) but works for every single text → the flush does not reject, and none of the batch reply's results is used. The fake was then called once per text, with single texts, in batch order, each call finishing before the next began; the bucket is written in one `write` call holding every entry, each with its single-text result; no skip is counted. `warn` got exactly one line, naming the language pair, the number of texts and the batch's failure (the thrown message; for a wrong count, how many results came back for how many texts).
  - [ ] A fake that throws only for one particular text (it works for every other text, batched or alone) → the flush does not reject. Every text of the batch was retried alone, in batch order, those after the failing one included. The bucket's other entries are written in one `write` call, without that text's feature. The text is counted as a transliteration-error skip under the bucket's language pair. `warn` got two lines: the batch's failure, then one naming the language pair, that text's feature (type letter + ID), the text and the fake's error message. A text longer than 200 characters appears as its first 200 characters. The same when the fake, instead of throwing, returns no result or two results for that text alone; its line then gives how many results came back instead of an error message.
  - [ ] A blank single-text result is an empty-result skip, not a transliteration error: a fake that fails for the whole batch and returns a whitespace-only string for one text alone → that entry is not written; one empty-result skip, no transliteration-error skip.
  - [ ] A pair that fails for every text (a fake that throws for every call of one language pair, and works for another pair in the same flush) → the flush does not reject; the working pair is written; the failing pair gets no `write` call, and each of its texts is counted under it. Its reports are capped: with 12 texts in the failing bucket, `warn` got exactly 11 lines for that pair: the batch's failure, the first 9 skipped texts, and a last one saying that its further failures are only counted. A second flush with more failing texts of that pair adds to its count but prints nothing more for it, while a failure of another pair is still reported.
  - [ ] `TransliteratorUnavailableError` is never retried or skipped: a fake whose batch call rejects with one → the flush rejects with that same error; the fake was not called again for that bucket; nothing from the bucket is written; no skip is counted, and nothing is reported for it. The same when the batch call fails with an ordinary error and a single-text call then rejects with a `TransliteratorUnavailableError`: the flush rejects with it, and no further single-text call is made for that batch.
  - [ ] A fill whose text fails `validateLanguage` for its source language is never queued: it is checked once, per `(feature, target)`, at hand-in, not deferred to flush time. The failure is counted as a validation skip.
  - [ ] Bucket targets store only `{ osmType, osmId }`, never a redundant `lang` field.
  - [ ] The direct-write queue, holding Serbian values, copy-backs and as-is copies side by side, flushes when it reaches `--batch-size` entries (a feature adding two entries counts as two), and writes through `write` without calling `transliterate()` for any of them.
  - [ ] Every direct-write entry carries its own `guarded` flag; only Section 3.4 step 3's plain `name:sr` entry is ever unguarded (copy-backs and as-is copies are guarded, whatever their language).
  - [ ] A step-4 `sr` fill goes into the ordinary `(fromLanguage, 'sr')` bucket alongside other entries for that pair, is transliterated by a normal `transliterate()` call on flush, and is written guarded, not through the direct-write queue.
  - [ ] Two targets of one feature in different scripts go into different buckets, each with its own per-script source.
  - [ ] One statement, one key: hand the engine, written by hand in the Section 7.1 shape, the three direct writes that fixture `hr-mixed` should produce (guarded `name:hr`, guarded `name:sr-Cyrl`, unguarded `name:sr`) → three separate `write` calls, one key each. No `write` call ever lists a feature twice. (Task 8 repeats this with real `planFeature` output.)
  - [ ] Same key, two flags (hand-made entries: `planFeature` never queues a guarded `name:sr`, but the grouping must not rely on that, Section 3.3): in one flush, a guarded `name:sr` entry for one feature, and a guarded `name:sr-Cyrl` backup plus an unguarded `name:sr` overwrite for another → two separate `name:sr` calls, one `guarded: true` and one `guarded: false` (never one call with one flag for both), the unguarded one last; both row counts go to `sr`.
  - [ ] Write order: in a flush covering buckets and direct writes, every unguarded call comes after every guarded call. In particular `name:sr-Cyrl` comes before `name:sr`, even if the direct writes were handed in the opposite order.
  - [ ] Crash between the two: a fake `write` failing on the unguarded `name:sr` call → the flush rejects, and the `name:sr-Cyrl` call had already completed. Failing on the first call instead → the unguarded call was never made.
  - [ ] A feature's backup and overwrite are never split across flushes: with `--batch-size 1` (the direct-write queue reaches its threshold after the feature's first entry), both Serbian entries still go out in the same flush, in the right order.
  - [ ] Never more than one `write` in flight: a fake `write` that counts how many calls are running at once, and takes a moment to finish, never sees more than 1 during a full flush of several buckets and direct-write groups. (Task 17 repeats this with the pool.)
  - [ ] Totals, with a fake `write` returning fixed row counts: a bucket's count goes to its `toLanguage`; a copy-back group's to its own language; an as-is group's to its target language; the `name:sr` and `name:sr-Latn:x-translit` groups' to `sr`; the `name:sr-Cyrl` group's to no language.

### Task 8. Wire the core pipeline together (Sections 6, 7.1)
- [ ] In `src/index.ts`, write `planFeature(feature, location, options)` → `{ fills, directWrites, noPrimarySource }` (Section 7.1), calling Task 4 → Task 5 → Task 6. Export it with the types `Feature`, `FeatureLocation`, `BoundaryChainItem`, `PipelineOptions`, `PipelineResult`, `Fill` and `DirectWrite`.
  - It does not call Task 7: it queues nothing and keeps no state. Its fills are *before* the script check, which the engine performs when it takes the result.
  - `noPrimarySource` is `true` when Task 5 returned nothing.
  - Task 4 is called once per feature, over the chain. Its result goes both to Task 5 (Tier 1) and to Task 6 (Section 3.4 step 2), instead of either one calling it or Task 6 re-deriving it. `countryCode` goes to Task 5 only.
  - Task 5 and Task 6 each check the feature's own `default_language` first (if it is a `boundary=administrative` with a non-blank one) before using Task 4's result. This mirrors Tier 1's two-part check, and together it implements Section 3's "region".
  - Task 6 does not short-circuit when Task 5 found nothing: Section 3.4 steps 1–3 don't read Task 5's result, so they run anyway (and then produce nothing, Section 3.4); only step 4 is skipped.
- [ ] Pipeline tests:
  - [ ] The Montreal fixture end to end → resolves to `fr` through Quebec's `default_language` and returns the expected fills.
  - [ ] Fixture `russian-town` end to end → primary `ru`; every Latin-script fill (`fr`, `pl`, …) has `fromLanguage` `ru`. Then hand the fills to a Task 7 engine built with the library's real `transliterate` and a fake `write`, and look at the values written for `fr`, `pl`, `lt` and `cs` (`en` and `de` are present, so not targets): each must be that language's own form of the Russian name. Assert that `fr` and `pl` differ from both exonyms (on 1.4.58: `Iaroslavl`, `Jarosławl`), and print all four. Don't assert this for every language: `ru`→`de` gives `Jaroslawl`, the same as the German exonym.
  - [ ] Fixture `copies` → the source is not `fi`; it is Tier 3's detected language. `az`, `lt`, `lv`, `sq` and `sr` get nothing (no fill, no direct write); the detected language itself (`en` on 1.4.58) gets an as-is copy of `name`, the only direct write; every other target is a fill from the detected language. Hand the fills to a Task 7 engine with the real `transliterate` and a fake `write`, and assert that the Latin-script targets outside the five (`fr`, `de`, `it`, …) get `name` unchanged. That is the library's own `established` rule for a Latin-script source (Section 1), not this tool's; if a library update changes it, update this expectation (and see the next test), don't add code to force it.
  - [ ] That rule must hold for every pair, not only for this fixture's source: it is what makes the as-is copy into a detected or country-chosen Latin-script source language safe (Section 3.3). Check it for fixture `copies`'s `name` and for a few names with letters outside basic Latin (e.g. `Kraków`, `Göteborg`, `Montréal`, `Łódź`). For each text, each Latin-script `from` that `validateLanguage(from, text)` accepts, and each Latin-script `to` outside the five, `to` ≠ `from`, `transliterate(text, { from, to, spelling: 'established' })` returns the text unchanged (true on 1.4.58). Leave out the `from` languages a text fails: `transliterate` throws for them (`validateLanguage('en', 'Kraków')` is `false`). If a library update breaks this, revisit that rule in the spec instead of only updating the test.
  - [ ] The country fallback: a Latin `name`, no region `default_language`, location `{ chain: [<a boundary without default_language>], countryCode: 'pl' }` → source `pl` from the bare `name`; exactly one `name:pl` entry, a guarded direct write holding the bare `name` (the as-is copy of Section 3.3, "Country source language"; a country source never gets a copy-back besides it); and Latin-script targets such as `lt` are ordinary fills from `pl`.
  - [ ] Fixture `hu-sr-cyrillic` → `noPrimarySource: false` (the source is `sr`, `Đurđevo`, from Tier 1's attempt (c)); the direct writes are a guarded `name:sr-Cyrl` (the original) and an unguarded `name:sr` (`Đurđevo`); no copy-back, and no fill targets `sr`; every other target is a fill from `sr`. Hand the fills to a Task 7 engine with the real `transliterate` and a fake `write`: `hu` and `de` get `Đurđevo`, and `ru` gets `Джурджево` (on 1.4.58).
  - [ ] A whole-feature skip writes nothing: whenever `noPrimarySource` is `true`, `directWrites` is empty too (Section 7.1). Check it across all fixtures, and on the whole-feature skips of Tasks 5 and 6: fixture `hu-sr-cyrillic` with region `default_language=hu`; `name=Бачка Топола / Topolya` in `hu;sr`, `sr;hu` and `sr`; a feature with only `name:sr-Cyrl=София`.
  - [ ] Fixture `hu-sr-latin` → `noPrimarySource: false`, and the source is detected by Tier 3: not `hu` from the bare `name`, and not `sr` from a wrongly made attempt (c). Every fill has `fromLanguage` `en` (on 1.4.58), and the only direct write is the detected language's own as-is copy, `name:en`: no `name:hu` copy-back, and no Serbian entry of any kind (no `name:sr`, `name:sr-Cyrl` or `name:sr-Latn:x-translit`). No fill targets `sr`.
  - [ ] Section 3.2 and Section 3.4 agree on a Cyrillic `name` in a multilingual region, wherever `sr` stands in the list: region `default_language=sr;hu`, and once `hu;sr`, `name=Нови Сад`, no tags → the primary source is `sr` (`Novi Sad`, from the bare `name`, not detected), and the direct writes are the guarded `name:sr-Cyrl` backup and the unguarded `name:sr` overwrite. There is no `(…, 'sr')` fill and no copy-back (in `hu;sr`, no `name:hu` copy-back either). Hand the fills to a Task 7 engine with the real `transliterate` and a fake `write`: `de` and `pl` get `Novi Sad` (from Tier 3's `ru` they would get `Nowi Sad`), `hu` gets `Novi Sad` (from `ru`: `Novi Szad`), and `ru` gets `Нови Сад` (on 1.4.58).
  - [ ] Canonically equivalent input gives identical output: for the Montreal fixture, fixture `hr-mixed`, and a region-`pl` feature with `name=Montréal`, build a copy with every `name`/`name:*` value in NFD (and one with extra surrounding spaces). `planFeature` on the copy deep-equals `planFeature` on the original.
  - [ ] Hand the Montreal and `hr-mixed` results to a Task 7 engine with fake `transliterate` and `write`, then flush everything → the fake `write` saw one key per call and no feature twice in one call, the guarded calls came before the unguarded one, and the engine's per-language totals match the fake's row counts. This is the first place the pipeline and the engine run together; it needs no database.
- [ ] `planFeature` takes plain objects and touches no database, and the engine with fakes needs none either. So these tests are ordinary `*.test.ts` files run by plain `npx vitest run`. Phase 1 is complete when that run and `npm run typecheck` pass.

## Phase 2 — PostgreSQL Adapter, CLI, and End-to-End

### Task 9. Write the `osm2pgsql` import config (Sections 6, 3.3)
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

local function has_tags(tags)
    return next(tags) ~= nil
end

-- Values of these keys that are drawn as areas although the key is otherwise linear.
local area_values = {
    highway = { services = true, rest_area = true },
    railway = { station = true },
    aerialway = { station = true },
    waterway = { riverbank = true, dock = true, boatyard = true },
}
-- Keys whose closed ways are lines unless area=yes or one of area_values says otherwise.
local linear_keys = { 'highway', 'railway', 'waterway', 'barrier', 'aerialway' }
-- Single values of otherwise area-like keys that are lines.
-- (Not natural=coastline: a closed coastline is an island, an area.)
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
    if not has_tags(object.tags) then return end
    tables.features:insert({ tags = object.tags, geom = object:as_point() })
end

function osm2pgsql.process_way(object)
    if not has_tags(object.tags) then return end
    local geom = (object.is_closed and is_area(object.tags))
        and object:as_polygon()
        or object:as_linestring()
    tables.features:insert({ tags = object.tags, geom = geom })
end

function osm2pgsql.process_relation(object)
    if not has_tags(object.tags) then return end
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
  - `projection = 4326` is required, not a style choice (Section 6). With any other SRID (the default is 3857), `osm2pgsql` puts a trigger (`features_osm2pgsql_valid`) on the table during the import that silently discards every row whose geometry fails `ST_IsValid`, and projection to 3857 can make a valid ring invalid. That would drop the feature with its tags. Task 10's smoke test guards this.
  - `create_index = 'always'` forces the `(osm_type, osm_id)` index even under the `--slim --drop` import (Task 10). Without it, that index is only built when the import is kept for updates (`--slim` without `--drop`), and the batched `UPDATE` and the read queries would scan the whole table.
  - `indexes = {}` switches off the GIST index on `geom` that `osm2pgsql` would otherwise add. The tool never searches by shape (it asks PostGIS for one point per row), so that index would only cost import time, disk space, and work on every `UPDATE`. It is separate from `create_index`, so the id index is still built (Task 10's smoke test checks both). Like `create_index`, it needs `osm2pgsql` 1.8.0+. With it, `features` has exactly one index, the same as `test/setup.sql`.
  - Objects with no tags are skipped; otherwise every point that only shapes a road or lake would become a row.
  - Nodes become points. Ways become lines, unless they are closed and `is_area` says they are an area: those become polygons (lakes drawn as a single way). `is_area` honours an explicit `area=yes` or `area=no` first: a pedestrian square `highway=pedestrian` + `area=yes` is a polygon, and a closed `railway=rail` + `area=no` is a line. Otherwise the tag rules decide: roads, railways, rivers, barriers, runways, running tracks, city walls, piers and the like stay lines, and everything else is an area. A closed `natural=coastline` (an island) is an area too. osm2pgsql's example configs (`generic.lua`) check `area` first the same way, but then list the *area* keys, and treat a closed way as a line when it has none. This config lists the *linear* keys and values instead, because every other in-scope class (Section 4) is drawn as an area. In particular, a closed `boundary=administrative` way must stay a polygon, or its point would lie on the border. This is not cosmetic (Section 6): the point sent to Nominatim must lie on the feature, and the point of a polygon built from a closed track loop lies in the middle of the loop, off the track. When unsure whether a value is linear, storing an area as a line is the smaller error. Its point still lies on the feature, but on its outline, where a boundary may run (a lake shore that is also a border).
  - Relations are kept only for `type=boundary`, `type=multipolygon` (lakes and areas drawn as relations) and `type=waterway` (rivers); anything else (bus routes, …) is skipped.
  - `geom` can be NULL: for a relation the extract cuts off (some member ways are missing), or for a closed way whose outline crosses itself. (A way that loses only some nodes is still built from the remaining ones, if enough remain.) Those rows are kept on purpose (there is no `not_null` on `geom`): they include edge-of-extract boundary relations, which can carry their own `default_language`. The tool copes with a missing geometry (Section 3; Task 12).
- [ ] Create `test/setup.sql` with this content. The integration tests of Tasks 12, 13 and 15 don't run `osm2pgsql`; they use a throwaway database set up from this one file:
```sql
CREATE EXTENSION IF NOT EXISTS postgis;

-- What import/features.lua produces (Spec Section 6).
CREATE TABLE features (
    osm_type char(1) NOT NULL,
    osm_id   bigint  NOT NULL,
    tags     jsonb,
    geom     geometry(Geometry, 4326)
);
CREATE INDEX ON features USING btree (osm_type, osm_id);
```
  - It gives the tests the same `features` table the Lua config builds (same columns, same single index) without `osm2pgsql` or a slow import. Task 10's smoke test catches any difference.
  - The SRID is declared on purpose and must be 4326, the `projection` that `import/features.lua` sets (Task 9); the read query sends the point to Nominatim as it is. Task 10 confirms it.
  - It deliberately has no `osm_transliterator_checkpoint` table: the tool creates that itself (Task 13's single definition), and two tests (Tasks 13, 15) must start from a database without it. A test that needs the table gets it from the tool's create function.
  - How tests use it: each integration-test run creates a throwaway database (e.g. with `createdb`), runs `test/setup.sql` in it, inserts rows directly with SQL, and drops the database at the end.
  - Tests reach PostgreSQL through `PGHOST`, `PGPORT`, `PGUSER` and `PGPASSWORD`, which `pg`, `createdb` and `psql` all understand. The user needs permission to create databases and to create the PostGIS extension, which PostgreSQL normally allows only to a superuser (on a managed service, its admin role). Two ways to handle that:
    - **(A) On your own machine:** connect the tests as a superuser.
    - **(B) On a shared server:** have an administrator enable PostGIS once in the `template1` database (every database `createdb` makes afterwards already has it), and delete the `CREATE EXTENSION IF NOT EXISTS postgis;` line from `test/setup.sql`. The tests can then run as an ordinary user who may create databases.

### Task 10. Set up a real local database
- [ ] Download one extract, Geofabrik's `quebec-latest.osm.pbf`, and use this same file for both imports below (`osm2pgsql` and Nominatim), so that they cover exactly the same region.
- [ ] Create the database (`createdb <your-db-name>`) and enable PostGIS in it (`CREATE EXTENSION IF NOT EXISTS postgis;`) *before* importing. This needs the same rights as in Task 9 (a superuser, or skip the statement if `template1` already has PostGIS). `osm2pgsql` needs PostGIS to create the geometry column, and Task 12's read query needs `ST_IsValid` and `ST_PointOnSurface`.
- [ ] `osm2pgsql --version` must report **1.8.0 or newer** (Task 9's `create_index = 'always'` and `indexes = {}` first appeared in 1.8.0).
- [ ] Import: `osm2pgsql -O flex -S import/features.lua --slim --drop -d <your-db-name> quebec-latest.osm.pbf`. This produces the single `features` table, with only its id index.
  - Without `--slim`, `osm2pgsql` keeps all its working data in RAM, and the import fails if there is not enough. `--slim` keeps it in temporary database tables instead, so the import works with little RAM. The price is extra free disk space while it runs, and a much slower import if the node cache is too small. `--cache <MB>` sets that cache (default 800). As a rule of thumb, use a bit more than the `.pbf` file's size, or, if RAM is smaller than that, about 75% of RAM, leaving enough for PostgreSQL. Raise it if you have RAM to spare.
  - `--drop` deletes the temporary tables when the import ends. The tool never applies change files, so nothing is lost by dropping them.
- [ ] For every later import into the same database (a fresh extract, a changed `import/features.lua`): first delete the checkpoint with `DROP TABLE IF EXISTS osm_transliterator_checkpoint;` (the tool recreates the table when it needs it). Otherwise the next run resumes at the old position and silently skips features (Section 3).
- [ ] Separately, stand up a self-hosted Nominatim instance from the same `quebec-latest.osm.pbf`, built with the `extratags` import style (Section 6). Before writing any code against it, confirm that `default_language` survives: `/lookup?osm_ids=R<Quebec's relation ID>&extratags=1&format=jsonv2`. (If Task 2 found no `default_language` on Quebec, use the replacement region chosen there.) Keep the instance frozen: don't set up Nominatim's replication updates, and don't re-import it while a run of the tool is unfinished, resumes included (Section 3, "Frozen inputs").
- [ ] Confirm that Montreal and its containing boundaries are present in both places: as rows in `features`, and in Nominatim (a `/reverse` call at Montreal's coordinates returns a result).
- [ ] Record the exact versions in a new file, `TESTED_WITH.md` at the repository root (Section 6), one line per tool:
  - Node.js: `node --version`;
  - `osm2pgsql --version`;
  - PostgreSQL: `psql -d <your-db-name> -c 'select version();'`;
  - PostGIS and GEOS: `psql -d <your-db-name> -c 'select postgis_full_version();'` (the broken-shape behaviour tested in Task 12 can differ between versions);
  - Nominatim: the `software_version` field of `<nominatim-url>/status?format=json`, together with its import style (`extratags`).
  Update the file whenever one of them changes.
- [ ] Schema smoke test (an integration test, since it needs `osm2pgsql`):
  - Save a tiny `.osm` file as `test/fixtures/tiny.osm`: a few tagged objects (a node, a way, a small relation).
  - Import it with `import/features.lua` into one throwaway database (with PostGIS enabled first), using the real import's options: `osm2pgsql -O flex -S import/features.lua --slim --drop -d <throwaway-db> test/fixtures/tiny.osm`.
  - Run `test/setup.sql` in a second throwaway database.
  - Compare the two `features` tables: columns, types and nullability (`information_schema.columns`); the geometry column's type and SRID (`geometry_columns`); and all indexes (`pg_indexes`; compare the indexed columns and the index method, not the generated name). Each table must have exactly one index, the `(osm_type, osm_id)` one. That proves `create_index = 'always'` still builds the id index under `--slim --drop`, and that `indexes = {}` keeps the default geometry index away.
  - The test fails on any difference. An index difference means the Lua config is what to fix (it must give exactly the one id index). For any other difference, fix `test/setup.sql` to match what `osm2pgsql` really builds (this is where the 4326 SRID is confirmed). Also assert that `features` has no trigger left (`information_schema.triggers`). That alone proves nothing about lost rows: under `--slim --drop` osm2pgsql removes its validity trigger after the import even in 3857, so only the next check catches the loss.
  - Closed ways become polygons only when they are areas (Section 6; Task 9's `is_area`). Put into `tiny.osm`:
    - a named, closed, square `railway=rail` way with `area=no`;
    - the same without `area`;
    - a named, closed `highway=pedestrian` way with `area=yes` (a pedestrian square);
    - a named, closed `natural=water` way with no `area`;
    - a named, closed `boundary=administrative` way with no `area`.
    Assert `GeometryType(geom)`: `LINESTRING` for both railways, `POLYGON` for the square, the lake and the boundary. For both railways, also assert that `ST_PointOnSurface(geom)` lies on the track (`ST_DWithin(point, geom, 1e-9)`), not in the middle of the loop.
  - No row may be lost at import (Section 6). Put into `tiny.osm` a named, in-scope closed way (e.g. `natural=water`) whose ring osm2pgsql accepts and that is valid in 4326 but self-intersecting once projected to 3857: a long, slanted edge with a vertex just beside it, so close that the non-linear Mercator latitude scale moves the vertex to the edge's other side. The test checks the fixture itself first: in PostGIS, the ring as a 4326 polygon is `ST_IsValid`, and `ST_Transform(…, 3857)` of it is not (adjust the coordinates until both hold). Then assert that the imported `features` holds a row with that way's `osm_type`/`osm_id` and exactly its tags. Run the same import once more with a temporary copy of the config that lacks the `projection = 4326` setting, and print whether the row was dropped there, so the reason for the setting stays visible.

### Task 11. `adapter/nominatim` (Section 7.1)
- [ ] Before writing code, call your Task 10 instance by hand (curl or a browser) and look at the real replies. Confirm the exact request parameters and response shapes from what you see, not from Nominatim's general docs, and note which version you saw them on (it must be the one in `TESTED_WITH.md`). The calls:
  - `/reverse` for Montreal with `zoom=15&layer=address&format=jsonv2`, and once more without `zoom` and `layer`, to see the difference (that one answers with the nearest street or building);
  - `/details` (with `addressdetails=1`) for the `place_id` the first call returns;
  - `/lookup` (with `extratags=1`) for Quebec's boundary;
  - `/reverse` with a latitude that is not a number, e.g. `lat=abc`, to see what a real Nominatim error looks like next to the "no data" reply you get in open water. Note the HTTP status of both. Don't use an out-of-range latitude like `lat=999` for this: Nominatim 5.3.0 answers it with the same plain-text "Unable to geocode" as open water.
  The country is not asked from Nominatim at all (Section 7.1 step 5): it comes from `features` through `findCountryBoundary` (Task 12).
  `/details` is a debugging endpoint whose output can change between versions; the contract test at the end of this task guards against that.
- [ ] Implement Section 7.1 exactly: "Building the location" steps 1–6, the three caches, the counts, the normal-reply rules, the 60-second timeout, and URLs built from `--nominatim-url` without a trailing `/`. The location returned is `{ chain, countryCode? }`; a "no data" reply gives `{ chain: [] }`. Plan-level details:
  - The adapter is created with a `findCountryBoundary(countryCode)` function (Section 7.1 step 5). Task 12 writes the real one; the unit tests here pass a fake that records its calls.
  - Keep the counts (ignored entries per `admin_level`, `unknown`, `country`) where `run` can fetch them for the summary, e.g. through a small `ignoredEntryCounts()` function on the adapter.
  - Build the timeout from an `AbortController` and `setTimeout`: create the controller, start a 60-second timer that calls `controller.abort()`, pass the controller's `signal` to `fetch`, and clear the timer in a `finally` block once the reply body has been read (or the request has failed). That way the 60 seconds cover the whole request and no timer is left running. Don't use `AbortSignal.timeout(60_000)`: it runs on a timer inside Node that fake timers can't control, so the unit test below couldn't make it fire without really waiting 60 seconds.
  - Error messages name the request and what was wrong. The adapter doesn't know which feature a call is for: `run` puts the feature's type letter and ID in front (Task 15).
  - The adapter is never called for a feature without coordinates: Task 15 uses `{ chain: [] }` instead.
- [ ] Unit tests with a fake `fetch`:
  - [ ] A request that never answers is aborted at the timeout and surfaces as an error, not as "no hierarchy". Use fake timers, so the test doesn't really wait: the fake `fetch` rejects when its signal aborts (as the real one does), and the test moves the fake clock forward 60 seconds. Do it for each of the three request types. A request that does answer leaves no timer running (e.g. `vi.getTimerCount()` is 0 afterwards).
  - [ ] A `/reverse` reply `{"error":"Unable to geocode"}` with HTTP 200 → an empty chain and no country code; neither `/details`, `/lookup` nor `findCountryBoundary` is called.
  - [ ] Only that exact reply means "no data" (Section 7.1 step 1). Each of these throws, and the message names the request: the same body served with HTTP 503, and once with 429; `{"error":"Service unavailable"}` with HTTP 200, and once with 503; an HTTP 502 with an HTML body. None of them gives an empty chain.
  - [ ] The country code: a `/details` reply with `country_code` ` PL ` → `countryCode` `pl`. It is returned also when step 3 kept an `admin_level` 2 entry (no `findCountryBoundary` call), and also when `findCountryBoundary` finds nothing. A reply without `country_code`, or with a blank one, gives no `countryCode`. A second feature with the same `place_id` gets the same `countryCode` from the cache, without a second `/details` call.
  - [ ] A `/reverse` reply whose `error` is an object, e.g. `{"error":{"code":400,"message":"Parameter 'lat' must be a number."}}` → the call throws, with a message that names the request and includes that `code` and `message`; neither `/details` nor `/lookup` is called. Serve the fake reply once with HTTP 200 and once with 400: both must throw (an `error` object is a failure whatever the status).
  - [ ] `isaddress` (Section 7.1 step 3): an address list with an unselected boundary (`isaddress: false`, `admin_level` 6, an `osm_id`, whose `/lookup` result carries `default_language=en`) next to the selected boundary at the same rank (`isaddress: true`, `admin_level` 6, no `default_language`) and a selected parent (`admin_level` 4, `default_language=fr`) → the chain holds the selected level-6 boundary and the parent, not the unselected one; `/lookup` is never asked about the unselected ID; `core/boundary-index` over that chain gives `fr`. The unselected entry is not counted. An unselected administrative `admin_level` 2 entry with an ID does not stop the country step. A `/details` entry without a boolean `isaddress` is a wrong-shaped reply and throws.
  - [ ] The synthetic country result (Section 7.1 step 1): a zoom-15 `/reverse` reply with no `place_id`, `osm_type` or `osm_id`, `category` `place`, `type` `country` and `address.country_code` `ca` → no `/details` call, no throw; `countryCode` `ca`; the country step runs with that code. The same without `address.country_code` → no `countryCode`, no `findCountryBoundary` call, counted under `country`. A reply without `place_id` of any other shape (e.g. `category` `boundary`) still throws.
  - [ ] A `/details` address list that mixes a non-boundary entry, a `boundary` entry that isn't `administrative`, an administrative entry (at a level other than 2) with no `osm_id`, and valid administrative entries in scrambled order → only the valid administrative entries come back, sorted by `admin_level`, largest first; two entries with the same level keep their relative order. Give one `admin_level` as text (`"4"`) and one `osm_type` spelled out (`relation`): its chain `id` must still start with the letter. The entry without an `osm_id` is counted under its `admin_level`.
  - [ ] The country in 5.3.0's shape (`class` `place`, `type` `country`, no `osm_id`, no `admin_level`) is not an administrative entry: the filter drops it and it is not counted (step 5 reads the country instead). An administrative entry with `admin_level` 2 and no ID (a shape other versions may use) is likewise dropped uncounted, while the entries below it still form the chain. An administrative entry with `admin_level` 2 *and* an ID is looked up like any other boundary (its `default_language`, if any, ends up in its chain item), and the country step doesn't run for that feature. An administrative entry with no numeric `admin_level` is ignored and counted under `unknown`. The counts add up across features.
  - [ ] The country step: a `/details` reply with top-level `country_code` `ca` and no administrative `admin_level` 2 entry → one `findCountryBoundary('ca')` call, and no further Nominatim request for the country (no second `/reverse`). If the fake returns `{ id: 'R1428125', defaultLanguage: 'en' }`, the chain's last item is exactly that, after the nearer boundaries, and `/lookup` is never asked about `R1428125`. If it returns `{ id: 'R1428125' }` (no `defaultLanguage`), the last item has no `defaultLanguage` and `/lookup` is still not asked.
  - [ ] The country cache, both outcomes: a second feature in the same country (`ca`, another `place_id`) makes no second `findCountryBoundary` call; a feature in another country (`de`) makes exactly one. When the fake returns nothing for `ca`, the feature gets no country item and is counted under `country`. A later `ca` feature makes no new call and is counted too.
  - [ ] Order and restarts don't matter (Section 7.1 step 5): features A and B, both `ca`, at different coordinates and with different `place_id`s. Run A then B through one adapter, B alone through a fresh adapter (a restart between A and B), and B then A through another fresh one. B's location deep-equals across all three. The fake `fetch` would answer a country-zoom `/reverse` differently for A and B, and it must never be called with `zoom=3` at all.
  - [ ] A `/details` reply with no `country_code` (or a blank one) makes no `findCountryBoundary` call and is counted under `country`. A feature for which step 3 kept an administrative `admin_level` 2 entry with an ID makes no `findCountryBoundary` call and is not counted under `country`.
  - [ ] A `findCountryBoundary` that rejects → the adapter's call rejects with that error (a real failure; nothing is cached, and the feature is not counted under `country`).
  - [ ] The `default_language` cache: a second feature in the same province but another area (its `/reverse` reply has a different `place_id`, so it gets its own `/details` reply) makes no `/lookup` call for boundaries already seen, including one that had no `default_language`. A feature with one new boundary asks `/lookup` about only that one, in a single call.
  - [ ] Each of these throws, with a message naming the request: any reply with a status other than 200, with or without an `error` field (for each of the three request types); a reply that isn't valid JSON; a `/reverse` reply that has no `place_id`, is not the exact "no data" reply and is not exactly the synthetic country result (this includes an `error` object and any other `error` text, tested above); a `/details` reply with no `address` list; a `/lookup` reply that isn't an array; an `error` field in a `/details` or `/lookup` reply. A `/details` reply with an empty `address` list and no `country_code` does not throw: it gives an empty chain.
  - [ ] A `--nominatim-url` with a trailing slash produces URLs without a double slash.
  - [ ] The per-feature `/reverse` URL (step 1) carries `zoom=15` and `layer=address`, and it is the only `/reverse` request made for a feature.
  - [ ] The `/details` cache: two features whose `/reverse` replies carry the same `place_id` cause exactly one `/details` call, and both get the same chain; a new `place_id` causes a new call. The counts still count features: if the cached reply has an ignored entry (or no country), the count goes up once for each of the two features.
- [ ] Integration tests against the real Task 10 instance (base URL from `NOMINATIM_URL`):
  - [ ] Montreal's coordinates → a chain that includes Quebec's boundary, with an `R…` `id` and `defaultLanguage` `fr`, and `countryCode` `ca`.
  - [ ] The country comes from `findCountryBoundary`, not from Nominatim: with a fake that returns `{ id: 'R1428125', defaultLanguage: 'en' }` for `ca`, the chain ends with exactly that item, and it was called once with `ca`. (The real query against the Task 10 database is tested in Task 12.)
  - [ ] A coordinate with no Nominatim coverage (e.g. open water) → "no hierarchy", not a throw.
- [ ] Contract test against the real instance. It is what tells you that a Nominatim upgrade broke something, so rerun it whenever the pinned version changes. It prints the Nominatim version it ran on and checks:
  - [ ] `/reverse` for a point in open water: record the HTTP status **and** the body. Assert status 200 and a body whose `error` is exactly the string `Unable to geocode`: the only reply the adapter treats as "no data" (Section 7.1 step 1). If your version answers otherwise (another status or another text), stop and update Section 7.1's no-data rule for that version before going on. Never widen it to "any text".
  - [ ] `/reverse` with a latitude that is not a number (e.g. `lat=abc&lon=0&zoom=15&layer=address&format=jsonv2`): record the status **and** the body; assert that the body's `error` is an object with `code` and `message`. That is what tells a real error apart from the "no data" reply above. Don't assert the status here: the adapter treats an `error` object as a failure whatever the status. Then run the adapter against the real instance through a `fetch` wrapper that replaces the `lat` value in the `/reverse` URL with `abc`, and assert that the adapter throws with that `code` and `message` in its message. (On Nominatim 5.3.0 this gives HTTP 400 and `{"error":{"code":400,"message":"Parameter 'lat' must be a number."}}`. Don't use `lat=999`: 5.3.0 answers that with the plain-text "Unable to geocode" and HTTP 200, so it is a "no data" case.) If your version answers this request differently (e.g. with a plain-text `error`, or no `error` at all), stop and revisit Section 7.1's rule for that version before going on.
  - [ ] `/reverse` for Montreal with `zoom=15&layer=address&format=jsonv2` (step 1): print the reply's `category`, `type`, `name` and `place_rank`, and assert `place_rank` ≤ 25: an area, or a place node inside one, not a street (26–27) or a building or POI (30). This guards Section 7.1 step 1 (otherwise features near borders silently get the neighbouring area's language). Then make the same call without `zoom` and `layer` and print it too, for comparison (normally a street or building).
  - [ ] `/details?place_id=…&addressdetails=1` for that call's `place_id`: print every administrative entry with its `admin_level`, `osm_type`, `osm_id` and name. Assert that:
    - every entry has `class`, `type`, `rank_address` and a boolean `isaddress` (print the entries with `isaddress: false`, if any);
    - every administrative entry has a numeric `admin_level`;
    - every one with `admin_level` above 2 has `osm_type` and `osm_id`;
    - Quebec's boundary is among them;
    - the adapter turns each entry's `osm_type` into `N`, `W` or `R` in the chain `id`s it builds. Print how your version spells `osm_type` in the raw reply (a letter or the full word); the adapter must accept both;
    - the reply has a top-level `country_code`, a non-empty string (print it).
    Print what the list has for the country: an entry with `class` `place` and `type` `country` (as on 5.3.0), or an administrative `admin_level` 2 entry, with or without an ID. The country itself comes from `features` (step 5, Task 12), not from this list.
  - [ ] `/lookup?osm_ids=<Quebec's id>&extratags=1&format=jsonv2`: the result has `osm_type` and `osm_id` (note how the type is spelled) and `extratags.default_language` = `fr`.
- [ ] Fallback: if the contract test shows that administrative entries *below* the country level (`admin_level` above 2) come back without OSM IDs on your version, don't work around it. Switch the design to finding the parent boundaries with PostGIS in `features` instead (boundary polygons that contain the feature's point, sorted by `admin_level`; their `default_language` tags are already there). That replaces `adapter/nominatim` and changes Sections 3, 7 and 7.1, so update those first, and only then continue. It also needs a GIST index on `geom`, which the import config switches off (Task 9) and which the tool may not create itself (Section 7), so Task 9's config, `test/setup.sql` and Section 6 change too. A missing ID on the country entry is not a reason to switch: the country has its own step 5. Nor are the rank-0 administrative levels (Section 3, known limit): they are an accepted limit of this design, not a contract failure.
- [ ] There is deliberately no startup version check (Section 6); the contract test is what vets an upgrade.

### Task 12. `adapter/postgres` — read side (Sections 3, 4, 7)
- [ ] The in-scope query (Section 4):
  - "Named" = a plain `name` key, or any key starting with `name:`. Check both, not just the plain one. Use a plain key-prefix test, e.g. `EXISTS (SELECT 1 FROM jsonb_object_keys(tags) AS k WHERE k LIKE 'name:%')`, which looks only at which keys exist, not at their values or at what follows the colon.
  - The POI carve-out: `amenity`, `shop`, `tourism`, `office`, `craft`, `healthcare` only with `--include-poi`; a feature that also matches a default class is included regardless.
  - Two entries of Section 4's list are not a plain "this key is present" test. `boundary=administrative` needs that exact value: a named feature with another `boundary` value (`protected_area`, `national_park`, …) is not in scope because of it. And relations tagged `type=waterway` are in scope by themselves, even without a `waterway=*` tag: don't forget the clause for them.
- [ ] Each row's point (Section 7, `adapter/postgres`): exactly the spec's expression (the `ST_IsValid` guard and the antimeridian branch), written inline in the query. `geom` is stored in 4326 (Task 9), so `lat`/`lon` are `ST_Y`/`ST_X` of that point, with no `ST_Transform`.
  - Return `osmType`, `osmId`, `tags`, `lat` and `lon` per row. `osmId` is a JavaScript `number` (`pg` returns `bigint` as a string, so convert); `lat`/`lon` are numbers or null (Section 7.1).
  - `lat` and `lon` can be null, and that must never fail the read or drop the feature. Three cases: `geom` is NULL (Task 9 keeps such rows); the point computation returns NULL; or the shape is broken but not NULL, and on some PostGIS/GEOS versions `ST_PointOnSurface` *raises an error* instead of returning NULL (hence the `ST_IsValid` guard). The last two tests below prove this on your versions.
  - Create no SQL function, view or index for this: the tool creates nothing in the database except the checkpoint table and its primary-key index (Section 7).
  - `ST_IsValid` prints a NOTICE (e.g. "Self-intersection at or near point …") for each broken shape. That is harmless, and rare on real data, because `osm2pgsql` already stores shapes it can't build as NULL.
- [ ] Read in one fixed order (type, then ID; Section 3) and in pages, so a large extract is never held in memory at once. Use keyset pagination: each page is its own short query, `WHERE (osm_type, osm_id) > ($1, $2) AND <scope> ORDER BY osm_type, osm_id LIMIT <page size>`, where `($1, $2)` is the last row of the previous page, or the saved checkpoint position (resuming means starting right after it).
  - Don't use a server-side cursor: it keeps one transaction open for the whole run (hours) while the tool rewrites millions of the rows it reads, which stops PostgreSQL from cleaning up old row versions.
  - Leave `$1` untyped (node-postgres sends it that way by default) or cast it to `char(1)`, never to `text`. With a `text` cast PostgreSQL can't use the `(osm_type, osm_id)` index to jump to the position and only filters by it, so every page starts again from the table's first row and each page is slower than the last. The `EXPLAIN` test below catches this.
- [ ] `findCountryBoundary(countryCode)` (Section 7, `adapter/postgres`; used by Task 11's country step): exactly the spec's query, with `$1` the code trimmed and upper-cased. It returns `{ id: 'R' + osm_id, defaultLanguage? }` (`osm_id` converted to a number first, `defaultLanguage` left out when the tag is missing) or nothing. It needs no cache of its own: Task 11 caches its outcomes per country code.
- [ ] Create the `pg` connection pool from `--db-url` (this module owns it; Task 13's write side uses the same pool) and offer a `close()` that ends it. `main` calls it when the run ends (Task 15).
- [ ] Tests (the integration ones run against a throwaway database set up from `test/setup.sql`, with rows inserted directly by SQL):
  - [ ] Only in-scope classes are returned; POI-only classes only with `--include-poi`.
  - [ ] A feature matching a default class and a POI class (e.g. `historic=monument` + `tourism=attraction`) is returned even without `--include-poi`.
  - [ ] A feature with only `name:<lang>` tags (no plain `name`) is "named" and returned.
  - [ ] A feature whose only name-like tag is `name:etymology` is "named" and returned (a plain key-prefix test).
  - [ ] A named relation tagged `type=waterway`, with no `waterway=*` tag, is returned; a relation of another `type` with none of Section 4's classes is not.
  - [ ] `boundary=administrative` is a value test: a named feature whose only class tag is `boundary=administrative` is returned; one whose only class tag is another `boundary` value (e.g. `boundary=national_park`) is not.
  - [ ] Rows come back sorted by type, then ID.
  - [ ] `osmId` comes back as a number, not a string; `lat`/`lon` as numbers or null.
  - [ ] Given a checkpoint position, the query resumes right after it, not from the start.
  - [ ] In a throwaway database of its own (so the extra rows can't affect the other tests), fill `features` with about 10,000 rows (`INSERT … SELECT … FROM generate_series(1, 10000)`), run `ANALYZE features`, and run `EXPLAIN (FORMAT JSON)` on the page query with a position, with the parameters sent exactly as the adapter sends them. The scan of `features` must be an Index Scan whose `Index Cond` holds the position comparison (`ROW(osm_type, osm_id) > ROW(…)`). With `$1::text` the plan shows an Index Scan with no `Index Cond` at all, so this test fails if someone adds that cast. Use a table this size: on a tiny one, the planner's choice doesn't reliably show the problem.
  - [ ] A shape's returned `lat`/`lon` lies on or inside its geometry; a point feature's matches its own coordinates; a line feature's (road or river) lies on the line.
  - [ ] A feature with a NULL `geom` (inserted directly) is returned, not dropped, with `lat` and `lon` both null.
  - [ ] One deliberately broken shape (invalid but not NULL), e.g. a self-intersecting "bowtie" `ST_GeomFromText('POLYGON((0 0, 2 2, 2 0, 0 2, 0 0))', 4326)` → the read query completes without error, the broken feature comes back with null `lat`/`lon` (no point is computed for an invalid shape), and the other rows of the same page are unaffected.
  - [ ] The antimeridian (Section 7, `adapter/postgres`):
    - A valid polygon that crosses ±180° unsplit, `ST_GeomFromText('POLYGON((179 -16, -179 -16, -179 -18, 179 -18, 179 -16))', 4326)` → `lat` between -18 and -16, and `abs(lon)` at least 179 and at most 180. First assert that the plain `ST_PointOnSurface` of this polygon lies far away (`abs(lon)` below 179; `0 -17` on GEOS 3.11), so the test shows what the branch prevents.
    - The same rectangle split correctly at ±180° into a two-part multipolygon, `MULTIPOLYGON(((179 -16, 180 -16, 180 -18, 179 -18, 179 -16)), ((-180 -16, -179 -16, -179 -18, -180 -18, -180 -16)))` → the same bounds. Its shifted form is invalid, so this is the plain point.
    - A polygon across 0° longitude (e.g. 1°W to 1°E) → the same point as the plain `ST_PointOnSurface`.
  - [ ] `findCountryBoundary`:
    - a relation with `boundary=administrative`, `admin_level=2`, `ISO3166-1:alpha2=CA` and `default_language=en` → `{ id: 'R<its id>', defaultLanguage: 'en' }` for `ca`, ` CA ` and `Ca`;
    - the same matched through `ISO3166-1=CA` alone;
    - found with a NULL `geom` too;
    - without `default_language` → no `defaultLanguage` field; with a blank one → returned exactly as stored;
    - two matching relations → the lower ID, whatever the insertion order;
    - nothing for a code no row has. Nothing for a matching way or node, for `admin_level=4`, and for `boundary=disputed`.
- [ ] By hand, on the Task 10 database (`psql -d <your-db-name>`): run the `findCountryBoundary` query with `$1` = `'CA'` and note the result for Task 18. Canada's relation is `R1428125`, and a Quebec extract usually keeps it with all its tags (its `geom` may be NULL). If no row comes back, country-level `default_language` values can't be read from this database, and every Canadian feature will count under `country`.

### Task 13. `adapter/postgres` — write side (Sections 3, 3.3)
- [ ] `write(batch)` (Section 7.1), the batched write of Section 3.3 (on the `jsonb` column from Task 9):
  - In: `{ key, guarded, entries: [{ osmType, osmId, value }] }`. Out: the number of rows the statement actually changed, read from the statement's result row count, not from the batch size.
  - One statement, one tag key: `$3` is the batch's single key.
  - Cast the type array to `char(1)[]`, matching the `osm_type` column, not `text[]` (otherwise the comparison runs as text and the `(osm_type, osm_id)` index can't be used).
  - Every write is guarded (the `NOT (f.tags ? $3::text)` clause), except the primary `name:sr` write: `guarded: false` uses the same statement with that clause removed.
  - Throw if a batch lists the same feature twice, writing nothing. (An `UPDATE … FROM` applies only one of several matching rows and doesn't say which, so the other write would be lost silently.)
  - If the database rejects the statement, rethrow its error with the tag key and the number of entries put in front (Section 3, "What the error says").
  - No `--prefixed` logic here: the function writes exactly the key it is given. Every key is decided upstream, in Task 6.
  - Writes go to the `osm2pgsql` database from Task 10, never to the Nominatim instance.
- [ ] Define `osm_transliterator_checkpoint` (Section 3) with exactly this statement. It is the table's one and only definition, deliberately not part of `test/setup.sql` (Task 9), so that tests can start from a database without it:
```sql
CREATE TABLE IF NOT EXISTS osm_transliterator_checkpoint (
    id         smallint    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    osm_type   char(1)     NOT NULL,
    osm_id     bigint      NOT NULL,
    flags      jsonb       NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
```
  - The `id` column makes the database itself enforce "one row only".
  - Provide functions to: create the table if missing (this statement); read the current row (`osmId` as a number, as in Task 12); overwrite it with a new position and the current run's flags; delete it.
  - Overwrite with `INSERT … ON CONFLICT (id) DO UPDATE`, setting `updated_at = now()`, so the old row is replaced: never merged, never duplicated.
  - `flags` is a JSON object `{ includePoi, prefixed, targetLangs }` in canonical form. `targetLangs` is the normalized, sorted list (Task 14), or `null` when the flag wasn't given or named all 52 languages (both mean "all 52", Section 5). So `fr,en` and `en,fr` never count as a mismatch, and neither do "no flag" and "all 52 listed". Compare parsed values, not text.
  - Don't store `--batch-size` or `--concurrency`: they don't change what gets written, so a resumed run may use different values.
- [ ] Integration tests (a test that needs the checkpoint table calls the create function first; `test/setup.sql` doesn't make it):
  - [ ] Write a batch keyed `name:<lang>`, read the row back: that key is set correctly and nothing else on the row changed.
  - [ ] The same with key `name:<lang>:x-translit`: exactly that key is set (the function writes the key it is given).
  - [ ] The returned number is the number of rows changed: a guarded batch in which one row already has the key returns one less than the batch size.
  - [ ] A guarded write for a key that already exists with a blank value changes no row (the guard only asks whether the key exists; Section 3).
  - [ ] A batch listing the same feature twice is rejected with an error, and nothing is written.
  - [ ] In a throwaway database of its own, fill `features` with about 10,000 rows (`INSERT … SELECT … FROM generate_series(1, 10000)`), run `ANALYZE features`, leave the planner settings alone, and run `EXPLAIN (FORMAT JSON)` on the write statement for a batch of a few entries, with its parameters sent exactly as `write` sends them. The scan of `features` must be an Index Scan whose `Index Cond` names both `osm_type` and `osm_id`. This catches a `text[]` cast where `char(1)[]` belongs: with `text[]` the plan scans the whole table (a Seq Scan). Don't test on a tiny table with `SET enable_seqscan = off`: there PostgreSQL uses the index with either cast (with `text[]` through an `Index Cond` on `osm_id` alone), so such a test passes whatever the cast is.
  - [ ] A guarded batch where one target row already has the key → that row is untouched, and the rest of the batch still succeeds.
  - [ ] An unguarded batch where the target row already has the key → the existing value is replaced (the opposite of the test above). Once more with an existing value that is blank: replaced too (Section 3).
  - [ ] A write the database rejects (e.g. a value containing a NUL character, which PostgreSQL doesn't accept in text) → an error that starts with the tag key and the number of entries; nothing from the batch is written.
  - [ ] Write a checkpoint row and read it back: position and flags round-trip correctly (`osmId` comes back as a number).
  - [ ] Overwrite an existing checkpoint row: the old position and flags are fully replaced, not merged, and the table still holds exactly one row.
  - [ ] Delete the checkpoint row: a later read finds nothing.
  - [ ] On a database without the table (run `DROP TABLE IF EXISTS osm_transliterator_checkpoint` first, in case an earlier test made it), the create function can be called twice without error, and the table then has exactly the statement's columns: names, types and nullability, as `information_schema.columns` reports them.
  - [ ] The database itself refuses a second row: inserting a row with `id = 2` fails.

### Task 14. `cli` (`src/main.ts` and `src/cli.ts`) — flags (Section 5)
- [ ] Split the program into two files (Section 7, `cli`), so tests can import the code without starting the program:
  - `src/cli.ts` is the entry file. Its whole content: the line `#!/usr/bin/env node`, an import of `main` from `./main`, and a call to `main()`. The `#!` line is what makes the built `bin` file executable (Task 18); tsdown builds this file as the executable (Task 1).
  - Everything else in Tasks 14 and 15 (flag parsing, `run`, `main`, `formatSummary`) goes in `src/main.ts`, which does nothing when imported. Tests import `src/main.ts`, never `src/cli.ts`.
  - Don't keep it all in one file that calls `main()` only "when run directly". The usual check, comparing `import.meta.url` with `process.argv[1]`, says "not direct" when the program is started through npm's `bin` link, so the installed command would silently do nothing.
- [ ] In `src/main.ts`, parse all eight flags with `util.parseArgs`, with the documented defaults. Missing `--db-url` or `--nominatim-url` → a clear error.
  - `--help`: `util.parseArgs` doesn't generate a usage message, so do it by hand. Detect `--help` *before* calling `parseArgs` (e.g. by looking for it in `process.argv`), so that it works without the required flags and next to an invalid flag. Print a short usage summary listing all eight flags and exit 0.
  - `parseArgs` throws by itself on an unknown flag, on a flag missing its value, and on a value that starts with a dash (`--concurrency -1` is rejected as "ambiguous"; only `--concurrency=-1` reaches your own check). Wrap the call in `try`/`catch` and send whatever it throws down the same path as every other startup error: the message to stderr, exit code 1, no stack trace.
- [ ] `--target-langs` (Section 5): trim and lower-case each item, drop repeats, sort alphabetically. Stop at startup, before touching the database, with an error naming the offending item(s), if the list is empty or contains anything that isn't one of the 52 (the Tier 4 list's codes; a code with a suffix like `sr-Cyrl` counts as unsupported). A list naming all 52 normalizes to the same value as leaving the flag out. Everything after this point, the checkpoint included, uses the normalized list.
- [ ] The other validation of Section 5: `--batch-size` and `--concurrency` must be whole numbers of at least 1 (anything else is an error naming the flag); the defaults are 500 and `os.availableParallelism()`; unknown flags and stray positional arguments are errors; errors go to stderr; the exit code is 0 after `--help` and 1 after any error.
- [ ] Unit tests: `--target-langs "fr, de,fr"` normalizes to `de,fr`; `de,fr` and `fr,de` normalize to the same list; `--target-langs xx` fails and names `xx`; `--target-langs sr-Cyrl` fails and names `sr-Cyrl`; an empty `--target-langs` fails; leaving the flag out means all 52; a `--target-langs` naming all 52, in any order, normalizes to exactly the same value as leaving it out.
- [ ] More unit tests: `--batch-size 0`, `--batch-size 1.5`, `--batch-size abc`, `--concurrency -1` (`parseArgs` rejects this form) and `--concurrency=-1` (your own check rejects this one) each fail and name the flag. A flag with no value (e.g. `--batch-size` as the last argument), an unknown flag and a stray positional argument fail too, with no stack trace. With no optional flags, the values are 500 and `os.availableParallelism()`. `--help` prints the usage to stdout and exits 0, even together with an invalid flag. Every error exits with code 1, with its message on stderr.

### Task 15. `cli` (`src/main.ts`) — orchestration, including saving and resuming progress (Sections 3, 5, 7)
- [ ] Make it testable: `src/main.ts` exports `run(options, deps)`.
  - `options` are the parsed flags (Task 14).
  - `deps` is everything the run talks to: the Nominatim adapter (Task 11; `main` creates it with the Postgres adapter's `findCountryBoundary`, Task 12); the Postgres adapter's read, write and checkpoint functions (Tasks 12–13); the function that provides the `transliterate` to use (the library's, or Task 17's pool-backed one); and `warn`, which prints a line on stderr (Section 7.1; tests pass one that records the lines).
  - `run` returns the summary as an object: the per-language totals; the four skip counts, the transliteration errors also per language pair; the counts of ignored boundary entries per `admin_level` plus the features without a country boundary (asked from the Nominatim adapter at the end; a plain object whose keys are the levels as text, `unknown`, or `country`); and whether the run was resumed.
  - `main()` only parses the arguments, builds the real `deps`, calls `run`, prints the summary (turned into text by a small `formatSummary`) or the error, and sets the exit code (Section 5).
- [ ] How the tests work:
  - They call `run` with fake `deps`, e.g. a fake Nominatim that records its calls and can be told to fail, or a `write` that throws on its Nth call.
  - Where a test says "kill a run", make a fake dependency throw at that moment, so that `run` stops right there and the checkpoint row stays in the throwaway database: a fake Nominatim or `write`, or a fake `transliterate` that rejects with a `TransliteratorUnavailableError` (an ordinary `transliterate` error is skipped and does not stop the run, Task 7). The restart is a second call to `run`.
  - The two tests marked "(process)" are the exception: they run the **built** CLI, `node dist/cli.mjs` (Task 1), as a real child process against the throwaway database, with a tiny fake HTTP server standing in for Nominatim.
  - Every test in this task uses a real throwaway database (Task 9), so all of them go in `*.integration.test.ts` files, not just the two "(process)" ones. Those two also need the build, which `npm run test:integration` runs first.
- [ ] On startup, make sure the checkpoint table exists (Task 13's create function), then read the row.
  - No row → start from the beginning.
  - A row → compare its stored flags with this run's `--include-poi`, `--target-langs` (normalized, Task 14) and `--prefixed`. If they don't match, stop immediately with a clear error telling the user to either rerun with the original flags or delete the `osm_transliterator_checkpoint` row. If they match, start the scan right after the saved position, and remember that this run is resumed (it changes the summary).
  - Only the flags are compared: the tool can't tell that `features` was re-imported after the checkpoint was saved (Section 3), which is why Task 10 says to delete the checkpoint before importing again. Nor can it tell that Nominatim's data or the tool's build changed since then. Keeping those the same is the operator's job (Section 3, "Frozen inputs"), and nothing here checks it.
- [ ] Before the loop, create the Task 7 engine with the real `write` (Task 13), `deps`' `warn`, and a `transliterate` function: the library's own at `--concurrency` 1, the worker-pool-backed one (Task 17) above 1. Until Task 17 exists, always pass the library's own.
- [ ] Go through the in-scope features in order (type, then ID). For each one:
  - If it has coordinates, get its location (chain and country code) from `adapter/nominatim` (Task 11). If `lat`/`lon` are null, don't call Nominatim at all: use `{ chain: [] }`, exactly like "no hierarchy" (Section 3; Task 12).
  - Call `planFeature(feature, location, { prefixed, targetLangs })` (Task 8; it resolves the region itself).
  - Count a `noPrimarySource: true` result as a whole-feature skip, then hand the result to the engine and wait for that call to finish (a threshold flush can happen inside it).
  - If the Nominatim call or `planFeature` throws, rethrow with the feature's type letter and ID put in front of the message (e.g. `W123456: …`). Don't wrap the errors that come out of the engine, a failed `write` (Task 13) or a failed worker pool (Task 17): a threshold flush can concern many features, and those errors already say what failed.
- [ ] Every `--batch-size` features, flush everything with the engine's flush-everything call (every bucket, full or not, and the direct-write queue) and wait until every write has actually finished, including any worker-thread transliterations (Task 17). Only then overwrite the checkpoint row with the current position and this run's flags. The direct-write queue is part of this: a checkpoint must never be saved while Serbian or copy-back writes for features before it are still unwritten.
- [ ] After the very last feature, flush everything once more and wait for it, the same way: nothing may be left unwritten when the run ends. If the scan reached the true end of the feature list (it wasn't interrupted), delete the checkpoint row.
- [ ] Always clean up:
  - `run` never closes the `deps` it was given (so a test can call it twice on the same ones). On any failure it simply rejects, leaving the checkpoint row exactly as the last successful flush left it.
  - `main()` closes what it created, the `pg` pool (Task 12) and any worker pool (Task 17), whether `run` finished or failed, so that the process can exit by itself. On failure it also prints the error to stderr and exits with code 1; after a clean finish it exits with code 0 (Section 5).
- [ ] Counting: keep a running count of whole-feature skips in the loop (from the `noPrimarySource` flags). The validation-skip count, the empty-result count, the transliteration-error counts (in total and per language pair) and the per-language totals come from the engine.
- [ ] The end-of-run summary (Section 5):
  - the engine's per-language totals, each a sum of real affected-row counts, not of entries queued; this includes `sr`, counted from its own write, and the copy-backs and as-is copies, counted under their own language; `name:sr-Cyrl` is not counted for anything;
  - all four skip counts (whole-feature skips from the loop; validation, empty-result and transliteration-error skips from the engine), and, only if there are any, the transliteration errors per language pair;
  - only if there are any, a line listing the ignored boundary entries per `admin_level` and the features without a country boundary, under `country` (from the Nominatim adapter, Task 11);
  - for a resumed run, a note at the top saying the counts cover only the work done since the resume (the counters aren't saved in the checkpoint).
- [ ] Tests:
  - [ ] Kill a run partway, restart it with the same flags → it picks up right after the saved position, not from the start.
  - [ ] Kill a run partway, restart it with a different `--target-langs` → it refuses to resume and reports the flag mismatch, instead of silently resuming from the old position.
  - [ ] Kill a run that used `--target-langs fr,en`, restart with `--target-langs en,fr` → it resumes (same setting: the list is normalized and stored sorted). Restart with a different `--batch-size` or `--concurrency` → it resumes too (those aren't stored). Kill a run that had no `--target-langs`, restart with a `--target-langs` naming all 52 → it resumes as well (Task 14).
  - [ ] A restart doesn't change output (Section 7.1 step 5). Use the real Task 11 adapter over a fake `fetch`, and the real `findCountryBoundary` over the throwaway database. Insert a Canada relation (`boundary=administrative`, `admin_level=2`, `ISO3166-1:alpha2=CA`, `default_language=en`, no `name` or `name:*` tag, so it is not itself in scope) and two in-scope features A and B with points (A before B in the scan order) whose bare names `detectLanguage` places as `en`, and which change when filled from `en` into `lt` (e.g. `Lakeview`, which gives `Leikviu` on 1.4.58). Use `--batch-size 1`. Both get `/details` replies with `country_code` `ca`, different `place_id`s and no boundary that carries a `default_language`. The fake also answers a country-zoom `/reverse` differently for them (Canada for A, the US for B), so a return to the old design would show. Run once uninterrupted, with `--prefixed`. In a second throwaway database with the same rows, kill a run with the same flags right after A's checkpoint, then restart it with those flags. B's final tags are identical in both databases; in both, B has a `name:lt:x-translit`, and it differs from its bare name (a fill from Canada's `en`; had B missed Canada's region, Tier 3 would have guessed `en`, and `lt` would get nothing); and the fake `fetch` never saw a `zoom=3` request. `name:en:x-translit` can't show the difference: Canada's copy-back and Tier 3's as-is copy of the detected language have the same key and value (Section 3.3, "Detected source language").
  - [ ] Make a Nominatim call fail partway (a fake that throws on its Nth call; Section 3) → `run` rejects immediately; the message starts with the type letter and ID of the feature being processed; the checkpoint row from the latest flush is still there (not deleted); a restart resumes from that position rather than starting over.
  - [ ] A fake `transliterate` that throws for one particular text, for one target language only (and works for everything else) → `run` doesn't reject: it finishes cleanly, and the checkpoint row is gone. Every other name is written, that feature's other languages included. The summary counts one transliteration error, under that language pair, and `formatSummary` prints the pair with its count (a run without transliteration errors lists no pair). The `warn` in `deps` got the lines naming the pair, the feature and the text (Task 7).
  - [ ] Kill a run with a fake `transliterate` that starts rejecting with a `TransliteratorUnavailableError` partway (a failed worker pool) → `run` rejects with that error; the checkpoint row from the latest flush is still there; a restart with a working `transliterate` resumes from it.
  - [ ] (process) Run the built CLI against the throwaway database, with at least one in-scope feature that has a point (so Nominatim is asked), and a fake HTTP server that answers every request with HTTP 500 → the error is printed to stderr and the process exits with code 1.
  - [ ] Let a run finish cleanly → the checkpoint row is gone. Run again → it does a full fresh scan and finds nothing new to fill. Use test data in which the first run skips no fill (no validation, empty-result or transliteration-error skips) and no source comes from Tier 3: a language skipped in the first run, a non-Latin-script language Tier 3 detected, or `az`, `lt`, `lv`, `sq` and `sr` under a Latin-script name Tier 3 guessed, can find a source in the second, because the names the first run wrote count as real ones then (Section 3, "Re-processing in default mode"; Task 16 mentions the same case).
  - [ ] A feature with null `lat`/`lon` never triggers a Nominatim call (use a fake that records its calls) and is processed with an empty chain and no country code. This includes a `boundary=administrative` feature with its own `default_language`, which is still filled from its own tags.
  - [ ] Checkpoint versus the direct-write queue: in a run where features get Serbian or copy-back writes, every time a checkpoint is saved (and after the final flush), the database already holds the direct writes of every feature up to that position.
  - [ ] When the fake Nominatim adapter reports ignored boundary entries (say two at `admin_level` 6) and features without a country boundary (say three under `country`) → `run`'s summary object carries those counts, and `formatSummary` prints a line for them (the `country` one included). When it reports none → that line is absent.
  - [ ] `run` reports a resumed run as resumed and a fresh run as not; `formatSummary` puts the "since the resume" note at the top only for a resumed run.
  - [ ] (process) After a clean finish the process exits by itself, with code 0: no open connection or worker keeps it alive.
  - [ ] On a database without the checkpoint table (run `DROP TABLE IF EXISTS osm_transliterator_checkpoint` first, in case an earlier test made it), the first run creates the table and starts from the beginning instead of failing.

### Task 16. End-to-end validation
A full run over the Task 10 database likely takes many hours: one sequential `/reverse` call per in-scope feature (`/details` is cached per area), so roughly the feature count × your instance's `/reverse` time. So: **Part 1** (below, now) is a partial run you stop yourself; **Part 2**, the one full run, is the last bullet of Task 18, when the code is final, so the long run is never repeated. Stopping is safe: the checkpoint is saved only after everything before it is written, and repeated work does no harm (writes only fill missing tags; the one overwrite, Serbian `name:sr`, is repeatable; Section 3.3, write order).

Part 1 — quick check on a partial run
- [ ] Do all of Part 1 on a **copy** of the Task 10 database, never on the original: Part 2 (Task 18) needs the original untouched, with no generated tags and no checkpoint row. Make the copy with `createdb -T <your-db-name> <your-db-name>_e2e` (no other session may be connected to `<your-db-name>` while it is copied), and use the copy's URL in every command and query below.
- [ ] Start the built CLI against the copy, `node dist/cli.mjs --db-url <url of the copy> --nominatim-url <url>`, and don't wait for it to finish. A small `--batch-size` (e.g. 100) makes the saved position move more often, which helps here. Features are processed in a fixed order: nodes first, then relations, then ways (roads and the like), by ID inside each group. So Montreal's city node and the boundary relations come long before the roads. `SELECT * FROM osm_transliterator_checkpoint;` shows the saved position.
- [ ] Watch its stderr. A transliteration-error line (Section 3.3) names a language pair and a text the library failed on. The run skips that name and goes on (Section 3, "Failures"), so note the pair and the text: each is a library bug to report or fix.
- [ ] Once the saved position has passed Montreal's features (compare as the tool does: type `N`, then `R`, then `W`; then by ID), confirm Montreal resolves through Quebec's `default_language=fr` and gets sensible fills: look at the `tags` of its rows in `features`. Expect most Latin-script languages to hold `Montréal` unchanged (that is `spelling: 'established'`), while `az`, `lt`, `lv`, `sq` and `sr` re-spell it from French, and the non-Latin-script ones transliterate it.
- [ ] Stop the run (Ctrl+C).
- [ ] The second-run check: already-filled languages are skipped, not overwritten (a consequence of Task 6, worth confirming directly).
  1. Save the tags of a handful of features at or before the saved position (Montreal's and a few others): `CREATE TABLE tags_before AS SELECT osm_type, osm_id, tags FROM features WHERE (osm_type, osm_id) IN (('N', <id>), ('R', <id>), …);`
  2. Delete the saved position, so the next run starts from the beginning instead of resuming: `DROP TABLE IF EXISTS osm_transliterator_checkpoint;` (Task 10).
  3. Start the CLI again. When its saved position has passed those features again, stop it.
  4. Run `SELECT b.osm_type, b.osm_id FROM tags_before b JOIN features f USING (osm_type, osm_id) WHERE NOT (f.tags @> b.tags);`. It must return no rows: everything that was there before is still there, with the same value. (A tag that wasn't there before may show up: a language the first pass had to skip, a non-Latin-script language Tier 3 detected for a feature, or `az`, `lt`, `lv`, `sq` and `sr` for a Latin-script name Tier 3 guessed, can find a source now. Only a changed or lost value is a failure.)
  5. Finish with `DROP TABLE tags_before;`. It is your own scratch table, not something the tool makes.
- [ ] Before dropping the copy, note one fill for Task 18's worker check: a feature early in the order (before the first saved position) and a non-Latin-script tag the run wrote on it that the original database doesn't have (e.g. `name:ka`; check with the same query on `<your-db-name>`). A non-Latin-script target other than the region language is always a transliteration fill, never a direct write (those only write `name:sr*`, the copy-back into the region language, and the as-is copy into a detected or country-chosen Latin-script language).
- [ ] Drop the copy: `dropdb <your-db-name>_e2e`.

Part 2 — the one full run
- [ ] Not now. Do it once, at the end of the build, as the last bullet of Task 18, with the installed package. The checks that need a complete run are listed there: it finishes by itself, the summary looks sensible, disputed-territory features, and features with no geometry.

## Phase 3 — Scale & Polish

### Task 17. Concurrency (Sections 3.3, 7)
- [ ] Build the worker-thread pool as its own adapter, outside `core/` (Section 7):
  - `src/adapter/transliteration-pool.ts` is the main-thread side. It starts `--concurrency` workers and exposes a function with the same signature as the library's `transliterate(texts, { from, to, spelling })`, passing all options on to the worker unchanged. It also offers a `close()` that terminates the workers; `main` calls it when the run ends (Task 15). When a worker fails itself (it crashes, exits or cannot be started), the function rejects the calls that worker was running, and every later call, with Task 7's `TransliteratorUnavailableError`, carrying what Node reported. Watch the worker's `error` and `exit` events for this, not only `new Worker` itself: a missing worker file doesn't make `new Worker` throw; it arrives as an `error` event (`MODULE_NOT_FOUND`), followed by `exit`. The pool never replaces a failed worker (Section 7).
  - `src/adapter/transliteration-worker.ts` is the worker side: it imports `transliterate-any-to-any` and only computes. It catches every error the library throws for a call and sends the message back, so that the main side rejects that call with an ordinary error carrying it, and the worker goes on.
  - `core/transliteration-engine` doesn't change at all: Task 15 already hands it a `transliterate` function, and now hands it the pool-backed one when `--concurrency` is above 1 (the library's own otherwise).
  - Keep the queueing map on the main thread only. Workers only compute and return results to the main thread, which performs every write; they never open a database connection.
- [ ] Add the worker as a third named entry in `tsdown.config.ts` (Task 1): `'transliteration-worker': 'src/adapter/transliteration-worker.ts'`. Confirm `npx tsdown` still succeeds with all three entries, and that the built worker sits flat in `dist/`, next to `dist/cli.mjs` (with tsdown 0.23: `dist/transliteration-worker.mjs`). Added as a plain file path instead, it would land in `dist/adapter/`, and the default path below would point at nothing.
- [ ] The pool must know where the worker file is, and that differs between a built run and a run from `src/`, so give it an optional `workerPath` setting (Section 7).
  - Its default is the built worker next to the running file, `new URL('./transliteration-worker.mjs', import.meta.url)`, using the real file name you saw in `dist/`. That is right for the built CLI: tsdown puts the pool's code into `dist/cli.mjs` or into a shared chunk next to it, so `import.meta.url` points into `dist/` either way.
  - The tests below run the pool from `src/`, where that default points at nothing, so they pass `workerPath` explicitly, pointing at the built worker in `dist/`. They therefore need a build first: put them in a `*.integration.test.ts` file (Task 1), so that `npm run test:integration`, which builds first, runs them.
  - Task 18 tests the default path, from the installed package.
- [ ] Tests:
  - [ ] The pool-backed function returns the same results, in the same order, as the library's own `transliterate` for the same input and options (`results[i]` belongs to `texts[i]`), including when several batches are in flight at once. Include a pair where `spelling` changes the result (e.g. `成都` from `zh` to `de`: `Chengdu` with `spelling: 'established'`, `Tschengdu` without), so the test fails if the pool drops the option.
  - [ ] Never more than one write in flight, now that transliteration runs in parallel: with the pool in place, run a full flush through the engine with a fake `write` that counts how many calls are running at once and takes a moment to finish; the count never goes above 1. (Only `transliterate()` runs in parallel; Section 3.3. Task 7 has the same test without the pool.)
  - [ ] "Flush complete" (Task 15) really waits for worker results and their writes, not just for work to be dispatched to the pool: e.g. test that the checkpoint is never saved while any dispatched worker job, or the write of its results, is still outstanding.
  - [ ] An error the library throws inside a worker makes the pool-backed function reject with an ordinary error carrying the library's message, not a `TransliteratorUnavailableError`. It must not hang or be swallowed, and the pool keeps working: later calls succeed. For this test, point `workerPath` at a tiny hand-written worker file under `test/fixtures/` that speaks the same messages as the real worker but throws for one chosen text. Through the engine (Task 7), with the same worker: the flush doesn't reject, the batch's other texts are written, and the chosen text is the one skipped and reported.
  - [ ] A failed worker stops the run. A second fixture worker ends its own thread when it receives a chosen text (`process.exit(3)` in a worker ends only that thread) → that call rejects with a `TransliteratorUnavailableError` whose message gives the exit code; every later call rejects with one too, and nothing hangs. A `workerPath` that points at no file → the first call rejects with a `TransliteratorUnavailableError` carrying Node's module-not-found error. Through the engine: the flush rejects with that error, and no text is retried alone.
  - [ ] `close()` really ends the workers: after it, a run with `--concurrency 2` finishes on its own with exit code 0, instead of hanging on live worker threads.

### Task 18. Package build
- [ ] `npm run typecheck` passes, and `npx tsdown` produces working ESM output with correct type declaration files (`dist/index.d.mts` with tsdown 0.23).
- [ ] The built CLI file (`dist/cli.mjs`, the one `bin` points at) starts with `#!/usr/bin/env node` and is executable. tsdown keeps the line and marks the file executable by itself.
- [ ] Test the package the way a user gets it, not just from source: run `npm pack`, install the resulting tarball into an empty folder, and run its `osm-transliterator` command there with `--help`. This also checks the `bin`, `exports` and `files` entries of `package.json`.
- [ ] List the tarball's contents (e.g. `tar -tzf <the .tgz file>`): `package/import/features.lua` is there next to the `package/dist/` files (Task 1's `files` entry puts it there), and `package/dist/transliteration-worker.mjs` sits right next to `package/dist/cli.mjs`.
- [ ] The one full run (Task 16, Part 2). From the installed package, run the command against the whole Task 10 database with `--concurrency 2`. This is the long run (likely many hours, see Task 16), so do it once, now that the code is final.
  - Start from the pristine Task 10 database (Task 16 ran on a copy). Before starting, confirm that no checkpoint row exists (`SELECT count(*) FROM osm_transliterator_checkpoint;` returns 0, or the table doesn't exist): otherwise the run would resume past an old prefix and the summary would cover only part of the data. If the database was ever written to, re-import it (Task 10) instead of only deleting the row: generated tags would stay behind.
  - Nothing else may write to `features` while the run goes (Section 3, exclusive write access). Nominatim's data and the installed package stay unchanged until it finishes, resumes included (Section 3, "Frozen inputs").
  - Check the built worker early: once the checkpoint row has passed the feature you noted in Task 16, that feature must have the non-Latin-script tag you noted (e.g. `name:ka`). That tag can only come from a transliteration fill, which at `--concurrency 2` runs on the pool, so this proves that the built pool finds the built worker file, which running from source cannot show. A moving checkpoint alone does not prove it: a batch of skipped features or direct writes only flushes without ever calling `transliterate()`. If it fails, you find out in minutes, not hours.
  - Watch stderr from the start. Transliteration-error lines (Section 3.3) mean the library failed on a text. Many of them for one pair from its first flush on mean the pair is broken (inside the worker, say). The run goes on regardless (Section 3, "Failures"): whether to stop it is your call, and Ctrl+C is safe.
  - Try to let the run go through in one piece. If you have to stop it, restart it with the same flags and it resumes from the saved position, but the final summary then covers only the work done since the last restart (Task 15).
  When it is done, check:
  - [ ] It finishes by itself with exit code 0 and prints the summary, and the checkpoint row is gone (`SELECT count(*) FROM osm_transliterator_checkpoint;` returns 0).
  - [ ] The summary looks sensible: look for anything surprising, such as a language with a total of 0, or a skip count that is very large compared with the number of features. `az`, `lt`, `lv`, `sq` and `sr` get nothing for a Latin-script name whose language Tier 3 only guessed (Section 3.3), so their totals can be well below those of other rarely tagged Latin-script languages: that is expected. A `country` line is expected if Task 12's check showed that the database has no relation for `ca`. Transliteration errors, if any, are listed per language pair: each pair, with the texts its stderr lines name, is a library bug to report or fix. Once the library is fixed, a later run fills those names in (Section 3, "Failures").
  - [ ] Disputed-territory features, if your extract has any, are filled exactly like anything else; no special-casing should exist (Section 4).
  - [ ] Features with no geometry: check `SELECT count(*) FROM features WHERE geom IS NULL;`. If there are some, confirm that the run still completed and processed them without calling Nominatim for them (Section 3).
