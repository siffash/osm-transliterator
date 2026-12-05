# Task 2. Gather real fixture data (Sections 3.1, 3.2)

Spec: [3.1 Language variants](../spec/03.1-language-variants.md), [3.2 Source language](../spec/03.2-source-language.md), [3.4 Serbian output](../spec/03.4-serbian-output.md), [3.5 Per-script source](../spec/03.5-per-script-source.md), [7.1 Interfaces](../spec/07.1-interfaces.md)

- [ ] First check that Quebec's boundary relation (61549) on openstreetmap.org carries `default_language=fr`; Tasks 10, 11 and 16 test against it. If it doesn't, write it into the hand-recorded JSON fixtures by hand (say so in the fixture), and for Tasks 10, 11 and 16 pick another region whose boundary does carry `default_language`, using that region's extract, main city and language in place of Quebec, Montreal and `fr`.
- [ ] Look up real features (openstreetmap.org or Overpass) and record their actual tags as JSON fixtures:
  - [ ] Montreal (`name`, `name:fr`, `name:en`, and Quebec's boundary `default_language`).
  - [ ] A feature tagged with both `name:sr-Cyrl` and `name:sr-Latn`.
  - [ ] A feature with only `name:sr-Cyrl` (no `name:sr-Latn`, no plain `name:sr`).
  - [ ] A feature with a bare Cyrillic `name:sr` (no suffix).
  - [ ] A feature with different `name:fr-FR` and `name:fr-CA` values (hand-construct if no real one turns up).
  - [ ] A feature with a mistagged script, e.g. a `name:zh` that is really Latin/pinyin (hand-construct if needed).
- [ ] Hand-construct four features for the Serbian, multilingual-region and direct-write tests (Tasks 5–8). Each gets a hand-built chain (Section 7.1), passed as the location `{ chain }` with no country code:
  - [ ] **`hu-sr-cyrillic`**: region `default_language=hu;sr`; no `name:*` tags; a Cyrillic `name` containing `ђ` or `ћ` (e.g. `Ђурђево`), which Tier 3 can't place (`detectLanguage` → `undefined`). Only Tier 1's attempt (c) can find the source: `sr`, from the Cyrillic `name` (Section 3.2); without it the feature would be a whole-feature skip. A variant must keep all three properties: `sr` after another _supported_ language in a multilingual list, a Cyrillic `name`, and `ђ`/`ћ` in it.
  - [ ] **`hr-mixed`**: region `default_language=hr`; a Latin bare `name`; no `name:hr`; a Cyrillic bare `name:sr`. It gets a `name:hr` copy-back _and_ the Serbian pair (`name:sr-Cyrl` backup, `name:sr` overwrite) in the same feature.
  - [ ] **`hu-sr-latin`**: region `default_language=hu;sr`; a Latin bare `name` that is valid for `sr` but that `detectLanguage` places as something else (e.g. `Szeged` → `en`); no `name:*` tags. Neither attempt (b) nor attempt (c) is made (Section 3.2): no `name:hu` copy-back, the source comes from Tier 3 (detected, Latin-script), and the feature gets no Serbian entry at all (Section 3.4 steps 2 and 4).
  - [ ] **`aoraki`**: region `default_language=mi;en`; `name=Aoraki`; no `name:*` tags. The region is multilingual, so Tier 1 must not take the bare `name` as English, although it passes `validateLanguage('en', …)` (Section 3.2): no `name:en` copy-back, and nothing for the five re-spelling targets. Its `en` comes only from Tier 3, as a guess.
- [ ] Hand-construct two features for the source rules (Sections 3.2, 3.5; Tasks 5, 6, 8), each with a hand-built location `{ chain, countryCode? }`:
  - [ ] **`copies`**: location `{ chain: [] }` (no region, no country code); a Latin `name` equal to `name:pl`, `name:fi` and `name:tr` (copies), no other tags. Tier 2 must not pick one of them. Use a name whose letters all three languages have and that `detectLanguage` places, e.g. `Brzeg` (→ `en`).
  - [ ] **`russian-town`**: region `default_language=ru`; e.g. `name=Ярославль`, `name:ru=Ярославль`, `name:en=Yaroslavl`, `name:de=Jaroslawl`; no `name:fr`, `name:pl`. The Latin-script targets must be filled from `ru`, not from `en` or `de`.
- [ ] Save them under `test/fixtures/*.json`. Later unit tests use these fixtures wherever they fit, instead of inventing similar examples.
  - Each file holds `feature` and `location` in the Section 7.1 shapes, so they go to `planFeature` as they are.
  - Tests load them with `loadFixture(name)` from `test/fixtures.ts`, not with a JSON import, which would type `osmType` as `string`. It checks the shape and returns a fresh copy on every call, so a test may edit what it gets. `test/fixtures.test.ts` fails if a fixture file is added or removed without updating `FIXTURE_NAMES`.
- [ ] Run `transliterate()` (with `spelling: 'established'`), `validateLanguage()` and `detectLanguage()` by hand on a few of them to sanity-check output quality before building on them.
