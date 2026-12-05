# osm-transliterator — Spec

Implementation spec. "Plan" = `docs/plan.md`. Section, step and item numbers are stable: the plan cites them.

## Terms

- **The 52 / supported language**: a code in the Tier 4 list (Section 3.2). That list is the tool's only list of supported languages.
- **Blank**: empty or whitespace-only (reading rule in Section 3).
- **Language tag**: a key `name:<tag>` where `<tag>` contains no `:`. **Base code**: the part of `<tag>` before the first `-` or `_`, compared case-insensitively (Section 3.1).
- **Marker**: a tool-made `…:x-translit` key (`name:<lang>:x-translit`; for Serbian `name:sr-Latn:x-translit`). It means "this language is already filled". It is never a candidate or a source, and its language is never redone.
- **Target**: a language the tool may fill: one of the 52, and in `--target-langs` when that flag is given.
- **Primary source**: Section 3.2's result. **Whole-feature skip**: Section 3.2 finds no primary source.
- **Region**: defined in Section 3.
- **Fill**: a value produced by `transliterate()`. It is queued in a `(fromLanguage, toLanguage)` bucket.
- **Direct write**: a value written without `transliterate()` (Serbian values, copy-backs, as-is copies). It is queued on the direct-write queue (Section 3.3).
- **Guarded write**: skips any row that already has the key. **Unguarded**: overwrites. Only the plain `name:sr` write of Section 3.4 step 3 is unguarded.

## 1. Overview

A CLI and a library (TypeScript, Node.js) that fills in missing `name:<lang>` tags on OpenStreetMap features, for every supported language, by transliterating from a name the feature already has.

- **Reads and writes** one PostgreSQL database imported with `osm2pgsql` (table `features`, Section 6). This is the user's local copy; the tool never modifies osm.org.
- **Reads only** a separately self-hosted Nominatim (imported with the `extratags` style, Section 6), and only to resolve administrative-boundary hierarchies. It never writes to Nominatim's tables.

**Transliteration library**: [`transliterate-any-to-any`](https://github.com/siffash/transliterate-any-to-any) (52 languages), version 1.4.58 or later (earlier versions' checks depend on Unicode normalization: Section 3, "Normalized on reading"). The API used:

- `transliterate(text: string | string[], { from?: string, to: string, spelling?: 'orthographic' | 'established' }): Promise<string | string[]>`. Codes are BCP-47. An array input returns an array of the same length and order. The tool ALWAYS passes `from` and `spelling: 'established'`; it never relies on the library guessing the source (Section 3.2 Tier 3 says why). The function throws when `from === to`, and when the text fails `validateLanguage(from, text)`.
  - What `established` does (Sections 3.3–3.5 rely on it): most Latin-script targets keep a Latin-script name unchanged (`Bordeaux` stays `Bordeaux` in `de`). For some scripts they use the established romanization (`成都` → `Chengdu` in `de`, not `Tschengdu`). Exactly five Latin-script targets, `az`, `lt`, `lv`, `sq` and `sr`, still re-spell a Latin-script name by its pronunciation in the source language (`Bordeaux` → `Bordo` in `lt`). For those five the source language must really be known. The option has no effect on non-Latin-script targets.
- `validateLanguage(langCode: string, text: string): boolean`: whether `text`'s script fits `langCode`. Never throws when `langCode` is one of the 52. Any other code may throw (`mi` and `sr-Latn` throw a `TypeError` on 1.4.58); the tool never passes one.
- `detectLanguage(text: string): string | undefined`: guesses the language from the letters alone. Where several languages share the letters, it picks the most common one (`ru` over `uk`; `en` over every other Latin-script language), so for Latin-script text it is a weak guess. Returns `undefined` for no letters, or for letters no supported language uses. **Throws** when the text mixes letters of different languages. Used only by Tier 3.
- `languages`: an object keyed by language code. `languages[code].script` is the script (`'Latn'` for Latin). Two languages share a script if and only if their `script` values are equal. Used by Sections 3.3 and 3.5. Its keys are the reference set for the Tier 4 list test (plan Task 5).
- `spellingAffects({ from, to })`: used only by the `RESPELLING_LATIN_TARGETS` test (Section 3.3).

## 2. OpenStreetMap Tag Conventions Used

| Tag | Meaning |
|---|---|
| `name` | The default name, conventionally in the locally dominant language. |
| `name:<lang>` | The name in language `<lang>` (BCP-47; may carry a script or region subtag, e.g. `name:sr-Cyrl`, `name:fr-CA`; see Section 3.1). Read as an existing name. Written by default. |
| `name:<lang>:x-translit` | Written instead of `name:<lang>` under `--prefixed`, so generated values stay apart from human ones. A marker. |
| `default_language` | Set on administrative-boundary relations: the language whose name is preferred for features inside the region (by OSM convention, the language `name` is written in there). Set on the largest region where it holds and overridden on sub-regions where it differs (Canada `en`, Quebec `fr` → `fr` applies inside Quebec). It may be a `;`-separated list for a multilingual region; OSM's guidance is that such a list does not say which language any one `name` is in (Section 3.2, "single-language region"). |
| `not:name[:lang]`, `old_name[:lang]` | Out of scope: never read, never written. |

## 3. Algorithm

Applies to every in-scope feature (Section 4). Features are processed one at a time, in one fixed order: by `osm_type`, then `osm_id`. The type is a single letter, so the order is `N` < `R` < `W`.

**Normalized on reading.** Every `name` and `name:<tag>` value (`:x-translit` keys included) is passed through `normalizeText` (NFC + trim, Section 6) as it is read, before anything else looks at it: the blank test, `validateLanguage`, the script tests of Section 3.4 (`isCyrillicScript`, `hasLatinLetter`, `hasCyrillicLetter`), `detectLanguage` and comparisons. The library's own checks (`validateLanguage`, `detectLanguage`) give the same result for canonically equivalent text from 1.4.58 on (1.4.57 did not: `validateLanguage('pl', 'Montre\u0301al')` was `true` but `validateLanguage('pl', 'Montréal')` was `false`), which is why 1.4.58 is the minimum version (Section 1). The tool does not rely on the library for this: it normalizes anyway, because its own script tests and comparisons need one form, and the values it writes must be the ones it checked. A Serbian conversion (`toLatin`'s output) is not read from a tag, so `findSerbianVariant` normalizes it before checking it (Section 3.4). Canonically equivalent tags therefore always give identical results (plan Task 8 tests it).

**Blank values (reading rule).** A blank `name` or `name:<tag>` counts as absent: it is never a candidate, never a source, and never makes a language present. A blank `default_language` counts as not set, so Tier 1's walk carries on to the next boundary up. This rule is about reading only:
- A guarded write only checks whether the key exists. So for a language whose tag is blank, the tool computes a fill that then changes no row. This is accepted (blank tags are very rare); do not special-case it.
- The one unguarded write, plain `name:sr` (Section 3.4 step 3), does replace a blank `name:sr`.

**Region.** The boundary that supplies the `default_language` Tier 1 uses:
- the feature itself, when it is `boundary=administrative` and has a non-blank `default_language`;
- otherwise the nearest boundary in the feature's ancestor chain that has a non-blank `default_language`. `adapter/nominatim` builds and caches the chain (Section 7.1; its country item comes from `features`, step 5); `core/boundary-index` walks it.

Known limit, accepted (do not try to prevent it): the chain comes from a single point. For a large feature (a province, a long river, a big lake), the chain can contain boundaries smaller than the feature. If one of them carries a different `default_language`, Tier 1 uses it, and the copy-back (Section 3.2) may then file the name under the wrong language.

Known limit, accepted (do not try to prevent it): the chain holds only the boundaries Nominatim selected for the address (Section 7.1 steps 2–3). Nominatim's default address-level settings give some administrative levels address rank 0, which leaves them out of every address hierarchy ("Places that should not appear in the address must have an address rank of 0", Nominatim's ranking docs). On 5.3.3 (`settings/address-levels.json`) these are the following `admin_level`s: Australia 6; Belgium 3 and 5; Brazil 5, 6 and 7; Czechia 6 and 7; Germany 5; the Netherlands 7 and 9; Russia 5 and 7; Spain 5. A `default_language` set on such a boundary is never read. A feature inside it, even an ordinary point, takes the next boundary up's language instead. That can make Tier 1 pick the wrong source language, and the copy-back can then file `name` under it. The fix would be the PostGIS design of plan Task 11's fallback, which finds every tagged boundary polygon that covers the point. It is deliberately not used.

**Checkpointing.**
- Every `--batch-size` features, the tool does a *full flush*: every bucket (full or not) and the direct-write queue, including worker-thread transliterations still in flight and the writes of their results. It waits until every one of those writes has completed. Only then does it save the position (OSM type and ID of the last finished feature) to the one-row table `osm_transliterator_checkpoint`.
- The row also stores the flags that affect scope or output: `--include-poi`, `--target-langs` (normalized as in Section 5) and `--prefixed`. It does not store `--batch-size` or `--concurrency`: they don't change what gets written, so they may differ on resume.
- Every run starts by reading the row:
  - no row → start from the beginning;
  - a row whose flags match exactly → resume right after the saved position;
  - a row whose flags differ → stop immediately, with an error telling the user to either rerun with the original flags or delete the `osm_transliterator_checkpoint` row.
  No flag controls any of this.
- Until the first checkpoint is saved there is no row, although values may already be written: the direct-write queue flushes whenever it fills, and the first full flush writes everything before it saves the row. A run stopped then leaves no row, so the next run starts from the beginning with whatever flags it is given. This is intended. It is the same as deleting the row, which is always allowed: nothing is skipped, because the new run covers every feature. The flag check protects only resuming, which would skip the features before the saved position under the new flags.
- When the feature list is exhausted, do one last full flush. Delete the row only after a clean, uninterrupted finish, that last flush included.
- `adapter/postgres` owns the table's SQL (create, read, write, delete); `cli` decides when to call it.
- **Exclusive write access (the operator's job, not enforced).** The tool is an operator-controlled batch job: for the whole run it must be the only writer to `features` and the only run against the database. Nothing checks this. Two runs at once would advance or delete each other's checkpoint (there is one row), and an edit made by anything else between planning and writing can make Section 3.4 step 3's unguarded `name:sr` overwrite stale (it was planned from the tags as read). The flush and checkpoint rules above are correct only under this single-writer assumption.
- The checkpoint cannot tell that `features` was re-imported after it was saved. A row left behind would make the next run resume at the old position and silently skip every feature before it. So the row (or the whole table; the tool recreates it) must be deleted before re-importing. There is no detection.
- **Frozen inputs (the operator's job, not enforced).** A run and every resume of it must see the same inputs:
  - the same Nominatim data: no re-import, and no replication updates until the run has finished;
  - the same build of the tool and of its libraries (`transliterate-any-to-any` included).

  The checkpoint stores only the flags, so nothing detects a change. If an input does change, the features before and after the saved position are planned from different data. For example, if a boundary's `default_language` changes from `en` to `fr`, features of one region get different source languages and copy-backs. Neither resuming nor deleting the row repairs that, because guarded writes never replace what the earlier part wrote. To regenerate under changed inputs, start again from a fresh import of `features` (deleting the row, as above).

**Failures.** These stop the whole run, with no retry and no skipping:
- a Nominatim error or timeout (Section 7.1);
- a failed database write;
- a failed worker pool: a worker that crashes, exits or cannot be started (Section 7, `adapter/transliteration-pool`);
- any other error, such as a lost connection, or an error thrown by `planFeature`.

Restarting is cheap, thanks to the checkpoint. Skipping instead would move the checkpoint past features that were never properly handled: a Nominatim outage, for one, would skip every feature until it ended. A failure of this kind that one particular record causes comes back at the same feature on every restart. Instead of skipping the record, the error must make it easy to find:

**What the error says.**
- An error from the Nominatim call or from `planFeature`, while one feature is being handled: `cli` puts that feature's type letter and ID in front of the message (e.g. `W123456: …`).
- A failed database write: the error names the tag key and the number of entries in the batch (`adapter/postgres`, Section 7).
- A failed worker pool: the error says that a worker failed, not a text, and carries what Node reported: the worker's error (e.g. a worker file that could not be found) or its exit code (`adapter/transliteration-pool`, Section 7).
- Any other error (a lost connection, say): its own message, unchanged.

In every case the checkpoint stays as the last successful flush left it.

**A failing `transliterate()` call never stops the run**, unless the worker pool behind it has failed (above). When a call throws, or returns the wrong number of results, the flush retries its batch one text at a time, writes the result of every text that works on its own, and skips each text whose own call fails (Section 3.3, "Flushing a bucket"). Each such skip is counted per language pair in the summary (Section 5) and reported on stderr as it happens (up to a limit per pair, Section 3.3), so none is silent. Why this differs from the failures above:
- The tool rules out the library's documented failures before every call: the text passes `validateLanguage(from, text)` (Section 3.3 step 4), and `from` is never `to`. What is left is the library failing on one particular text (a bug in its rules), or on whole language pairs (rules or a dictionary that fail to load). A passing glitch is already covered by the one-text-at-a-time retry.
- What still fails depends only on the library build and the text, so it comes back on every restart: a run that stopped for it would stop at the same place every time. And every way out would mean rerunning from the beginning: a fixed library is a changed input ("Frozen inputs", above), and leaving the language out through `--target-langs` no longer matches the checkpoint's flags.
- A skip costs one name in one language. A later run with a fixed library, started once this one has finished, fills those names in and leaves everything already written as it is.

Known limit, accepted (do not add a threshold that stops the run): a language pair that fails for every text is skipped for every feature. It shows on stderr at its first flush, and as a large count in the summary. Stopping the run is then the operator's call, and killing the process is always safe (below).

**Killing the process** at any moment is as safe for the data as a failure. The checkpoint is saved only after the writes it covers are complete, and the write order of Section 3.3 protects the one overwrite. No signal handling is needed.

**Re-processing in default mode (accepted; do not fix).** Without `--prefixed`, a name the tool wrote looks human-made when the feature is processed again. That happens after an interrupted run (features past the checkpoint may already be partly written) and on any later run. Such names can then become sources for languages that are still missing. They can also change which tier finds the source:
- With `established`, many Latin-script fills equal `name`. So Tier 2 may now find exactly one matching tag where it found none, or several where it found one.
- A feature whose source came from Tier 3 with a Latin-script `name` usually gets several Tier 2 matches on the next run (its Latin-script fills equal `name`, and so does the detected language's own as-is copy when it gets one), and is guessed again. With a non-Latin-script `name`, if exactly one tool-written tag equals `name` (a same-script fill that left it unchanged), Tier 2 takes that tag's language. The previously detected language, which got nothing (Section 3.3, "Detected source language"), is then filled from it.
- A Latin-script `name` guessed by Tier 3 can still get a known source on the next run, and then `az`, `lt`, `lv`, `sq` and `sr`, which the guess left without a value (Section 3.3, "Detected source language"), are re-spelled from that source. Tier 2 gives one when the earlier run wrote only one Latin-script tag equal to `name`, as a run limited by `--target-langs` can. Tier 1's attempt (a) gives one when the earlier run wrote `name:L` for Tier 1's `L`, as a fill or as an as-is copy, as a run with `L` among its targets normally does unless `L` is one of the five. For either tier, the tag must also pass `validateLanguage` for its language (Section 3.1). Examples: under `mi;en`, the first run writes `name:en=Aoraki`, the detected language's own as-is copy, and a later run takes it as English and re-spells `Aoraki` into the five (`name:lv=Eoraki` on 1.4.58). With `name=Szeged`, no region and no country code, a run with `--target-langs en` writes only `name:en=Szeged`, the detected language's own as-is copy, and a later run without the flag takes `en` from Tier 2 and writes `name:lt=Šedžd` (on 1.4.58).

With `--prefixed` none of this happens: markers are never sources.

**No location data.**
- A `/reverse` reply that reports no data (open sea, or a point outside the imported extract; Section 7.1 step 1) is not a failure. The feature simply has no region from the chain and no country code, and the cascade goes on.
- A feature with no computable point (`geom` is NULL, e.g. a relation that the extract cuts off, or the shape is broken; Section 7) is never sent to Nominatim. It is processed the same way, with `{ chain: [] }`.
- A `boundary=administrative` feature with its own `default_language` is still resolved through Tier 1's own-tag check and Section 3.4 step 2's own-tag check, and neither needs coordinates.

### 3.1 Resolving language variants (script and region subtags)

OSM does not validate `name:<lang>`. `<lang>` may carry a script subtag (`sr-Cyrl`, `sr-Latn`) or a region subtag (`fr-FR`, `fr-CA`), after a `-` or, occasionally, a `_`. The suffix cannot be trusted to mean any one thing, so the tool never interprets it. Instead, language tags are grouped by base code, and the text itself decides between variants. The base code is compared case-insensitively (`name:EN` counts as `en`). That applies to reading only: the tool writes its own keys exactly as spelled in this spec, with lowercase codes.

`resolveLanguageVariant(feature, baseLangCode)`:

1. Collect every tag whose key is either `name:<base>`, or `name:<base>` followed by `-` or `_` and then a remainder that contains no `:`. `<base>` is matched case-insensitively (for `sr`: `name:sr`, `name:SR`, `name:sr-Cyrl`, `name:sr-Latn`). Skip blank values. A key with any `:` after the language part is never collected. This excludes every `:x-translit` key, notably `name:sr-Latn:x-translit` (Section 3.4's `--prefixed` output), which must not be mistaken for a human `name:sr` variant.
2. Keep the candidates that pass `validateLanguage(base, value)`. This is what settles `sr-Cyrl` vs `sr-Latn`: the library's `sr` is Latin-script Serbian, so Cyrillic values fail.
3. None left → return nothing.
4. One left → return its value.
5. Several left (same base, same script, different values, e.g. `fr-FR` / `fr-CA`) → **tie-break**. This is one function, shared with `findSerbianVariant`. Apply the steps in order and stop as soon as one candidate remains:
   1. If some candidates have a key with no suffix, keep only those.
   2. If some remaining values equal the feature's `name` under `normalizeForComparison`, keep only those. (A feature with no `name` matches nothing, so all stay.)
   3. If some remaining keys spell the code in lowercase (the OSM convention; this matters for `name:EN` next to `name:en`), keep only those.
   4. Sort the remaining full keys in plain character-code order (not locale-aware) and take the first.

**Serbian source lookups.** `resolveLanguageVariant` never calls `findSerbianVariant` (Section 3.4) itself. Exactly four places call it. Lookups 1, 3 and 4 call it only after `resolveLanguageVariant(feature, 'sr')` has returned nothing; lookup 2 calls it in any case:

1. Tier 1, for `sr`. When `L` is `sr`: `findSerbianVariant(feature, name)` for attempt (b) (a single-language region; a multilingual region when `name` is `isCyrillicScript`; or a country `L` with no region language found); where (b) is not made (a multilingual region with any other `name`, or a country `L` under a region whose languages are all unsupported), `findSerbianVariant(feature)` without the extra candidate, as part of attempt (a). When `sr` comes later in the region's list: `findSerbianVariant(feature, name)` for attempt (c), which is made only for an `isCyrillicScript` `name`.
2. Tier 2: `findSerbianVariant(feature)`, called whether or not `resolveLanguageVariant(feature, 'sr')` returned a value. Serbian has a spelling in each script, and `name` may be written in either:
   - `sr` matches when `normalizeForComparison(name)` equals `normalizeForComparison` of either spelling: the Latin one, `resolveLanguageVariant(feature, 'sr')`, or the Cyrillic one, `findSerbianVariant(feature)`'s `.cyrillic`. A spelling that is absent matches nothing. `sr` is one code in Tier 2's count, whichever spelling matched. No converted value is compared: a Latin `name` does not match a Cyrillic-only tag through its conversion.
   - The source text is the Latin text that Tier 1 (a) and Tier 4 use for `sr`: `resolveLanguageVariant(feature, 'sr')` when it returns a value, otherwise `findSerbianVariant`'s `.latin`.
   - Why both spellings: `name=Нови Сад` with `name:sr-Cyrl=Нови Сад` must match `sr` (the common case), and adding a correct `name:sr-Latn=Novi Sad` must not change that. If Tier 2 compared only with the Latin tag once one exists, it would miss the match, and Tier 3 would guess `ru` (on 1.4.58), so `de` and `pl` would get `Nowi Sad` instead of `Novi Sad`.
3. Tier 4, when it reaches `sr`: `findSerbianVariant(feature)`. The source text is `.latin`.
4. Section 3.4 step 2, which decides what `name:sr` holds, independently of the three above.

### 3.2 Stage 1 — Determine the source language and text together

Try the tiers in order; the first one that yields a `(language, text)` pair wins. If none does, the feature is a whole-feature skip.

A feature may have no `name` at all (any `name:` key puts it in scope, Section 4). That is not an error:
- Tier 1's bare-`name` attempt has nothing to validate. For `L` = `sr`, `findSerbianVariant` still runs (from attempt (b), or from (a) where (b) is not made), with no extra candidate, and can still find a Cyrillic `name:sr*` tag. Attempt (c) is not made: it needs a Cyrillic `name`.
- Tiers 2 and 3 find nothing.

**The tier order is deliberate: the language of `name` is never guessed from a list.** The region's tag says it (Tier 1); where no region names a language, the country does (Tier 1's country fallback; where the region names only unsupported languages, the country picks only among tagged variants); failing Tier 1, a single tag holding the same text (Tier 2); failing that, the letters of `name` (Tier 3). Tier 4 does use a list, but only to choose among languages the feature is actually tagged with.

**Tier 1 — region default.**
- The raw value is the feature's own `default_language` when the feature is `boundary=administrative` and the tag is non-blank. Otherwise it is `core/boundary-index`'s result: the first non-blank `defaultLanguage` in the chain.
- Turn it into `L`: split on `;` (no `;` means a list of one item); trim and lower-case each item; strip any suffix (keep only the part before the first `-` or `_`); `L` = the first item that is one of the 52. Examples: `sr-Cyrl;en` → `sr`; `xx;en` → `en`; `hu;sr` → `hu`; ` FR ;en` → `fr`.
- **Single-language region**: after that same clean-up (with blank items dropped), the list holds exactly one distinct code, supported or not (`fr`, `sr-Cyrl;sr-Latn`). Two or more distinct codes make it **multilingual** (`mi;en`, `xx;en`, `hu;sr`), even when only one of them is among the 52. Section 3.4 step 2 uses the same test.
- **Tier 1 tries only `L`**, never the later items, with one exception: `sr`, for an all-Cyrillic `name` (attempt (c), below). If Tier 1 yields nothing, go to Tier 2, and do NOT try the country fallback: a region that gives an `L` is never overridden by the country. (For `hu;sr` with a Latin `name` and no `name:hu*` tag, Tier 1 finds nothing.)
- The attempts, (a) and (b) with `L`, (c) with `sr`:
  - (a) `resolveLanguageVariant(feature, L)`. For `L` = `sr` wherever (b) is not made, failing that, `findSerbianVariant(feature)` (tags only, no extra candidate) and its `.latin`;
  - (b) failing (a), the bare `name`, if `validateLanguage(L, name)`. For `L` = `sr`, instead call `findSerbianVariant(feature, name)` and use its `.latin`. Attempt (b) is made only:
    - in a single-language region;
    - in a multilingual region, only when `L` is `sr` and `name` is `isCyrillicScript` (Section 3.4, "Script tests"; the exception below);
    - with a country `L`, only when no region language was found at all (below).
  - (c) failing (a), only when `sr` is a later item of the region's list (not `L`) and `name` is `isCyrillicScript` (the exception below): the attempts that `L` = `sr` would make here, with `sr` as the language. First `resolveLanguageVariant(feature, 'sr')`; failing that, `findSerbianVariant(feature, name)` and its `.latin`. Such a region is multilingual and its `L` is not `sr`, so (b) is never made there. Attempt (c) never runs with a country `L`: a region that lists `sr` always gives an `L`.
  Any success is the source. Its language is `L` for (a) and (b), and `sr` for (c).
- Why (b) needs a single-language region: a list does not say which of its languages a bare `name` is in, and picking the first supported item would be guessing the language of `name` from a list, which this tier order rules out (above). Example: `default_language=mi;en`, `name=Aoraki`, no tags: `mi` is not one of the 52, so `L` is `en`, and `validateLanguage('en', 'Aoraki')` is `true`, yet the name is Māori. Making (b) here would take `Aoraki` as known English, and `az`, `lt`, `lv`, `sq` and `sr` would re-spell it as English. Instead the bare `name` goes on to Tiers 2–4. (Here Tier 3 detects `en`. As a guess, that leaves the five without a value instead of re-spelling `Aoraki` as English, and that is the only difference: every other target is filled from `en` either way, and `name:en` gets `Aoraki` either way, as the copy-back (b) would make or as the detected language's own as-is copy, Section 3.3, "Detected source language".) Explicitly tagged variants (attempt (a)) still count in a multilingual region.
- The one exception, `sr` in the region's list with an all-Cyrillic `name`, wherever `sr` stands in the list (`sr;hu` and `sr-Cyrl;en` through attempt (b), `hu;sr` through attempt (c)): here the evidence is the script, not the position in the list. A Cyrillic `name` can only be in one of the list's Cyrillic-script languages, and in such a list that is `sr` alone. `findSerbianVariant` also takes the `name` only if its conversion is valid Serbian Latin (Section 3.4). It is the same evidence, under the same condition, that Section 3.4 step 2 uses to write `name:sr` from that `name`, so the two agree: whenever step 2 passes `name`, Tier 1 makes the same call, unless `L`'s own tags gave the source first (Section 3.4, "The `name:sr` decision").
  - Without the exception, `Нови Сад` in a `sr;hu` or `hu;sr` region would be written into `name:sr` as Serbian, yet every fill would come from Tier 3's guess (`ru` on 1.4.58; `Зрењанин` is detected as `mk`): `de` and `pl` would get `Nowi Sad`, and `hu` would get `Novi Szad`. `Ђурђево` with no tags, whose `ђ` Tier 3 can't place, would get its `name:sr` and no fill in any language.
  - Where `sr` comes later in the list, it is tried only after `L`'s attempt (a): in a `hu;sr` region an explicit `name:hu` is still the source, as `L`'s tags are in any multilingual region. (In `sr;hu`, `name:hu` plays no part in Tier 1: `L` is `sr`.)
  - A Latin or mixed-script `name` never qualifies, so a Latin `name` in a `sr;hu` or `hu;sr` region still goes on to Tiers 2–4.
  - Known limit, accepted, the same as Section 3.4 step 2's: when another Cyrillic-script language is also listed (`sr;mk`, `mk;sr`, `bg;sr`, `rue;sr`), a `name` in that language whose conversion happens to be valid Serbian Latin is taken as Serbian.
- The region gives no `L` when no non-blank `default_language` is found at all (this includes an empty chain: no coordinates, or no Nominatim data, Section 3), or when none of its items is one of the 52. Then use the country fallback. That differs from a real Nominatim error, which stops the run.

**Tier 1's country fallback.** Used only when the region gives no `L`.
- `L` = what `core/country-languages` returns for the feature's `countryCode` (the ISO 3166-1 alpha-2 code from Nominatim, Section 7.1), e.g. `pl` → `pl`. No code, or a code the table has no entry for → Tier 1 finds nothing.
- With a country `L`, Tier 1 makes the same attempts (a) and (b) (attempt (c) needs `sr` in the region's list), with two differences:
  - Never a copy-back (`sourceKind` is never `'regionBareName'` here). The country is a weaker sign than the region (it can't know where a regional language is written in `name`), so it may pick the source language, but nothing written may claim that `name` is in it. When attempt (b) produced the source, `sourceKind` is `'countryBareName'` instead, and a Latin-script `L` outside `RESPELLING_LATIN_TARGETS` gets `name` as-is: for a Latin-script `name` that value doesn't depend on the language `name` is really in, so it claims nothing (Section 3.3, "Country source language"). Any other `L` gets nothing.
  - Attempt (b), the bare `name`, is made only when no non-blank `default_language` was found at all. When the region does have one but none of its items is among the 52 (`default_language=mi`, `xx;yy`), the region says `name` is in a language the tool doesn't support, and attributing `name` to the country's language would contradict it, just as picking an item from a multilingual list would. So only attempt (a), the tagged variants, is made, and the bare `name` goes on to Tiers 2–4 (as in a multilingual region).
- A `default_language` on the country relation itself is part of the chain (Section 7.1 step 5) and counts as the region. The table matters when the country relation has no `default_language`, or when `features` holds no relation for the country (Section 7.1 step 5).

**The country table** (`core/country-languages`) maps a lower-case ISO 3166-1 alpha-2 code to one of the 52.
- A country has an entry if and only if CLDR's territory data (`supplementalData.xml`, `territoryInfo`) lists exactly one language with `officialStatus` `official` or `de_facto_official` for it, and that language is one of the 52.
- Languages are compared by base code (the part of CLDR's code before any `_`), and each is counted once: Serbia (`sr` + `sr_Latn`) is one language, `sr`, and so is Montenegro (`sr_Latn` only).
- `official_regional` (e.g. Catalan in Spain) does not stop a country from having an entry. Countries with several nationwide official languages (Belgium, Switzerland, Canada, Finland, …) have no entry.
- The table is data in the code, built as described in the plan (Task 5). It is never read from CLDR at run time.
- Known limit, accepted: where a regional language is written in `name` and no boundary carries `default_language` at all, that `name` can pass the country language's script check. Only the `from` language of its fills is then wrong, and since there is no copy-back for a country `L`, nothing in the data claims a wrong language. (The as-is copy into a Latin-script country `L` outside the five does not depend on this: it is the value every Latin-script language outside the five gets from a Latin-script `name`. Like those values, it may not be the name actually used in `L`: a place named in a regional language often has a different name in the country's language, and when that name is not tagged, `name:L` gets the regional one.)

**Copy-back write.** It is produced when all of these hold:
- `sourceKind` is `'regionBareName'`: the source came from attempt (b) with an `L` from the region (never from the country), or from attempt (c)'s `findSerbianVariant` call (Output, below);
- the source's language is not `sr` (Section 3.4 has its own mechanism for `sr`). Test the source's own language, not the region's `L`: attempt (c)'s language is always `sr`, while its `L` is another language (`hu` in `hu;sr`). Together with the previous condition, this leaves attempt (b) in a single-language region, where the source's language is `L`;
- `L` is in `--target-langs`, when that flag is given;
- the feature has no marker `name:L:x-translit`, whether or not `--prefixed` is given. A marker means `L` is already filled (Terms), so a plain run after a `--prefixed` one must not add `name:L` beside it. `resolveLanguageVariant` never sees markers (Section 3.1), so this is checked explicitly, as in Section 3.3 step 1 and Section 3.4 step 1.

It is a guarded direct write:
- key: `name:L`, or `name:L:x-translit` under `--prefixed`;
- value: the source text, i.e. the bare `name` after `normalizeText`;
- `countsFor`: `L`.

It is a copy, not a transliteration, so it goes on the direct-write queue, not into a bucket. If a `name:L` tag exists with text in the wrong script, the guard leaves it alone and the write changes no row. The copy-back does not make `L` a fill target (Section 3.3 still excludes the source language). It does count toward `L` in the summary.

**Tier 2 — name-tag match.**
- Take every base code among the feature's language tags that is one of the 52. For each, compare `normalizeForComparison(name)` with `normalizeForComparison` of `resolveLanguageVariant(feature, code)` (for `sr`, with both its Latin and its Cyrillic spelling: Section 3.1, Serbian lookup 2).
- Exactly one code matches → it is the source: `language` = that code, `text` = its resolved value (for `sr`, its Latin text, Section 3.1, Serbian lookup 2).
- Several match → Tier 2 finds nothing, and the cascade moves on to Tier 3. Several equal tags (e.g. `name:pl`, `name:fi`, `name:tr`) are most likely copies of `name`, so picking one would be a guess (`fi`, first in Tier 4's list, would win most ties).
- None matches → Tier 2 finds nothing.

**Tier 3 — the letters of `name`.** Only for a feature that has a `name`.
- Call `detectLanguage(normalizeText(name))`.
- If it returns one of the 52, that is the source: `{ language: <detected>, text: <name>, sourceKind: 'detected' }`.
- `undefined`, or a throw (mixed scripts) → Tier 3 finds nothing. Catch the error: it never stops the run.
- A detected language is only a guess (especially for Latin-script text, where `detectLanguage` falls back to `en`), and the rest of the tool treats it as one. It never gets a copy-back: nothing written into `name:<detected>` relies on `name` being in that language. A Latin-script detected language outside `az`, `lt`, `lv`, `sq` and `sr` still gets `name` as-is, because for a Latin-script `name` that value doesn't depend on the guess; one of those five, or a non-Latin-script one, gets nothing. And a Latin-script `name` is never re-spelled from it into another Latin-script language, nor copied into one that would re-spell it: those five get nothing at all. Section 3.3, "Detected source language", has these rules and the reasons.
- Known limits, accepted: `Kraków` is detected as `es` (because of `ó`); Croatian `Đakovo` as `sr` (`đ`; Section 3.4 step 4); Serbian Cyrillic without a letter Russian lacks (`Нови Сад`) as `ru`.

**Tier 4 — ordered fallback.** Go through this list (shallowest orthographic depth first, deepest last) and use the first code for which `resolveLanguageVariant(feature, code)` returns a value (for `sr`, see Section 3.1, Serbian lookup 3):

```
fi, ka, tr, az, sr, hr, bs, mk, id, ms, sq, hy, es, it, cs, sk, lv, lt, et, ro, bg, kk, tg, hu, pl, sl, vi, ko, hi, mt, ca, pt, de, nl, uk, ru, el, sv, no, lb, is, bn, da, fr, en, th, ur, fa, ar, he, zh, ja
```

- This list must hold exactly the library's languages, each once (plan Task 5 tests it).
- It is the meaning of "the 52" everywhere: Tier 1's `L`, the country table's values, Tier 2's codes, the codes Tier 3 accepts, the fill targets (Section 3.3) and the `--target-langs` check (Section 5). A language that the library supports but the list leaves out is silently ignored everywhere: never a source, never filled.
- When the library gains a language, insert it by orthographic depth (for example, `tg` sits next to `kk`: both Cyrillic, with a largely sound-based spelling).

**Normalization.** Every candidate is already normalized before its first language check (Section 3, "Normalized on reading"; a Serbian conversion by `findSerbianVariant`, Section 3.4), so the selected text is exactly what each tier checked. It is sent to `transliterate()` as is.

**Output** (handed to Sections 3.3–3.5): `{ language, text, sourceKind }`, or nothing at all (a whole-feature skip; the caller counts it, Section 7.1; the resolver keeps no counter). `sourceKind` says which attempt produced the source, and is exactly one of:
- `'regionBareName'`: Tier 1's attempt (b), with an `L` from the region (a single-language region, or the all-Cyrillic `sr` exception), and the `findSerbianVariant(feature, name)` call of attempt (c) (the same exception). Only the copy-back reads it.
- `'countryBareName'`: Tier 1's attempt (b), with an `L` from the country fallback. Only Section 3.3's "Country source language" reads it.
- `'detected'`: Tier 3. Read by Section 3.3 and Section 3.4 step 4.
- `'tag'`: every other success, a tagged variant found by Tier 1's attempt (a), by attempt (c)'s `resolveLanguageVariant(feature, 'sr')`, by Tier 2 or by Tier 4.

For `sr`, attempt (b) gives `'regionBareName'` or `'countryBareName'`, and attempt (c)'s `findSerbianVariant` call gives `'regionBareName'`, even when `findSerbianVariant` ended up using a `name:sr*` tag. For `sr` nothing tells these apart from `'tag'`: the copy-back leaves `sr` out, the country rule leaves out the five, and Section 3.4 step 4 only asks whether the source was detected.

### 3.3 Stage 2 — Fill missing languages

If there is no primary source, no fills are produced for any language. Section 3.4 has no Serbian value to write then either: whenever its step 2 finds one, Section 3.2 has a primary source (Section 3.4, "The `name:sr` decision"). So a whole-feature skip gets no write at all.

**Targets of this loop**: the 51 languages of the 52 other than `sr`, minus the source language (excluded up front; this is not a skip), and limited to `--target-langs` when given. `--target-langs` never limits sources: a feature can use `name:en` as its source even when `en` is not a target, and the same holds for Section 3.5's map. `sr` is never part of this loop. Section 3.4 decides it, and its step 4 may feed an ordinary `(from, 'sr')` fill into the buckets below. The copy-back of Section 3.2 is a separate, one-time write, not part of this loop, and so is the as-is copy into a detected or country-chosen Latin-script source language ("Detected source language" and "Country source language", below).

For each target `T`:
1. Skip `T` if it is present: `resolveLanguageVariant(feature, T)` returns a value, or the feature has the marker `name:T:x-translit`. (A marker is tool-made, not human-checked, but `T` is filled and is never redone.)
2. Its source is Section 3.5's map lookup for `T`. This is not always the primary source.
3. If the primary source is detected, Latin-script, and `T` is in `RESPELLING_LATIN_TARGETS` → `T` gets nothing, neither a fill nor a copy ("Detected source language", below). Like the source language's exclusion, this is not a skip: nothing is counted.
4. Skip `T` if the source text fails `validateLanguage(sourceLanguage, text)`, checked against the source language, not `T`. This counts as a validation skip. It is a safety net: Tiers 1, 2 and 4 and the per-script map (Section 3.5) already validate their sources, Serbian conversions from Cyrillic included (Section 3.4, `findSerbianVariant`); Tier 3's source is the text `detectLanguage` placed, which is not separately validated. `core/transliteration-engine` performs this check when the fill is handed to it. So the fills `planFeature` returns are *before* this check (Section 7.1).
5. Otherwise queue the fill.

**Detected source language** (`sourceKind: 'detected'`).
- The detected language `D` is excluded from the fill targets, like any source language. Whether `name:D` gets a value depends on whether that value would depend on the guess:
  - **Latin-script `D` outside `RESPELLING_LATIN_TARGETS`**: it would not, so `D` gets the source text **as-is**, as a guarded direct write (no `transliterate()` call, key `name:D` or, under `--prefixed`, `name:D:x-translit`, `countsFor` `D`), unless `--target-langs` leaves `D` out or `D` is present (step 1's test). Under `established`, a Latin-script target outside the five keeps a Latin-script name unchanged from any Latin-script source (on 1.4.58 this holds for every such pair, plan Task 8 checks it). So `name:D = name` is what `D` would get whichever Latin-script language `name` is really in, and it is what every other Latin-script target outside the five gets here. It is not a copy-back, since it says nothing about the language of `name`. Leaving `D` out would leave a gap exactly where the guess falls, which is usually `en`. (For `Kraków`, detected as `es`, `name:es=Kraków` is written, just as `name:fr` and `name:de` get `Kraków`.)
  - **`D` in `RESPELLING_LATIN_TARGETS`**: `D` gets nothing. `D` re-spells a Latin-script name from any other language, so `name:D = name` would claim that `name` is in `D`: it would be the copy-back of a guess. Known cost, accepted: a right guess gets nothing either (`Klaipėda`, detected as `lt`, is Lithuanian, yet gets no `name:lt`), just as a country source in the five gets nothing ("Country source language", below). A detected `sr` is left to Section 3.4 step 4, with the same result.
  - **Non-Latin-script `D`**: `D` gets nothing. Here the value does depend on the language: a same-script fill re-spells the name (`Одеса` is detected as `ru` but is Ukrainian, and a `uk` → `ru` fill gives `Одесса`), so `name:D = name` would be the copy-back of a guess. A script that only one of the 52 uses is no exception: the name may still be in a language the tool doesn't support (Devanagari also writes Marathi and Nepali, the Hebrew script Yiddish), and even the country, a stronger sign, writes nothing into a non-Latin-script language ("Country source language", below).
- **Latin-script source** (`languages[language].script === 'Latn'`): every other target is an ordinary fill, from the detected language (or, for a non-Latin target, from Section 3.5's map), and `spelling: 'established'` decides what it gets. The exception is `RESPELLING_LATIN_TARGETS` = `az`, `lt`, `lv`, `sq`, `sr`: each of them gets **nothing**, neither a fill nor a direct write, because neither value would be right. A fill would re-spell `name` by its pronunciation in the source language, which here is only a guess (usually `en`): `Szeged`, a Hungarian name detected as `en`, would get `name:lt=Šedžd` instead of `Seged`, its re-spelling from Hungarian (on 1.4.58). A copy would claim a language: these five re-spell a Latin-script name from any other language, so `name:T = name` would claim that `name` is in `T` (the reason a country source in the five gets nothing, "Country source language", below), and the five copies would claim five different languages at once. `sr` is not in this loop; Section 3.4 step 4 applies the same rule to it. With a known source language (Tiers 1, 2 and 4), these five are filled normally. Non-Latin-script targets filled from the guess (no map entry for their script) depend on it just as much, yet they are still filled, as from any detected source: left empty, they would have no name in their own script at all, whereas `name` is already written in the five's script.
- **Non-Latin-script source**: every target other than `D` is an ordinary fill, including the targets that share the source's script.
- The as-is copy is not a fill. It never reaches a bucket, and step 4's check does not apply to it (`detectLanguage` already accepted the text).

**Country source language** (`sourceKind: 'countryBareName'`: Tier 1's country fallback took the bare `name` as language `L`, Section 3.2).
- `L` is excluded from the fill targets, like any source language, and gets no copy-back. Whether `name:L` gets a value follows the same test as for a detected language: would the value depend on `name` really being in `L`?
  - **Latin-script `L` outside `RESPELLING_LATIN_TARGETS`** (e.g. `pl`, `de`, `hu`): it would not, so `L` gets the source text **as-is**, unless `--target-langs` leaves `L` out or `L` is present (step 1's test). A Latin-script `name` (it passed `validateLanguage(L, name)`) filled into `L` from any Latin-script language is kept unchanged under `established` (as above; plan Task 8 checks every pair), so `name:L = name` is also what `L` would get if `name` were really in another Latin-script language, a regional one for example. Leaving `L` out would leave a gap exactly at the country's own language.
  - **`L` in `RESPELLING_LATIN_TARGETS`** (`az`, `lt`, `lv`, `sq`, `sr`): `L` gets nothing. These re-spell a Latin-script name from another language, so `name:L = name` would claim that `name` is in `L`. (Unlike a detected source, a country source counts as known, so the other four of the five are transliterated from `L` normally.) For `sr`, Section 3.4 step 4 applies the same rule.
  - **Non-Latin-script `L`** (e.g. `ru`, `ka`): `L` gets nothing, for the reason given for a non-Latin-script detected language.
- The write: a guarded direct write, no `transliterate()` call, key `name:L` (`name:L:x-translit` under `--prefixed`), value the source text (the bare `name` after `normalizeText`), `countsFor` `L`. It is an as-is copy, like the detected language's above: it never reaches a bucket, and step 4's check does not apply to it (Tier 1 already checked the text with `validateLanguage(L, …)`).
- It never doubles the copy-back, which needs `sourceKind: 'regionBareName'`.

`RESPELLING_LATIN_TARGETS` is one named constant. It must equal the set of Latin-script targets `to` ≠ `from` for which `spellingAffects({ from, to })` is `false`, taking a Latin-script `from` outside the set (e.g. `pl`). These are the targets the library re-spells whichever spelling is asked for. Plan Task 6 has a test that fails if a library update changes the set.

**Buckets.** Fills are grouped in memory by each fill's own `(fromLanguage, toLanguage)`, not by feature. One feature's fills can use different sources for different scripts (Section 3.5), so they can land in different buckets. A bucket holds:
- two index-aligned arrays: source texts, and targets `{ osmType, osmId }` (no language per entry: the bucket implies it);
- its one tag key, stored once. The key depends only on `toLanguage` and `--prefixed`, and `core/gap-analyzer` decides it (Section 7.1).

**Flush triggers.**
- A bucket flushes when it reaches `--batch-size` entries.
- The direct-write queue flushes when it reaches `--batch-size` entries. It counts entries, not features: one feature can add several.
- Every `--batch-size` features: flush everything, then save the checkpoint (Section 3).

A feature adds at most one entry per bucket, so a bucket reaches `--batch-size` no earlier than while the N-th feature is handed over (this happens, e.g. when every feature in an area carries only `name:en`). It then flushes itself just before the every-N flush, which finds it empty. Expected and harmless: both flushes follow the same write rules, and the checkpoint doesn't depend on which one fired. **Implement the per-bucket threshold anyway, exactly as described, with the single shared `--batch-size`; do not add a separate setting.** The direct-write queue can reach its threshold earlier, and does in practice.

**Flushing a bucket.**
1. Call `transliterate(texts, { from, to, spelling: 'established' })` once for the whole batch. (Every `transliterate()` call the tool makes passes `from` and `spelling: 'established'`.)
2. Check the reply before writing anything. If the call throws, or returns a different number of results than texts, none of its results is used: pairing them with targets by index could put values on the wrong features. Instead, retry the batch one text at a time: call `transliterate([text], { from, to, spelling: 'established' })` for every text of the batch, in batch order, each call finishing before the next one starts.
   - A call that returns exactly one result: that result stands for its text, as if the batch call had returned it.
   - A call that throws, or does not return exactly one result: the text is skipped, as a "transliteration error" skip counted under the bucket's language pair (Section 5). Nothing is written for it, and the run goes on (Section 3, "Failures").
   - The exception is a rejection with a `TransliteratorUnavailableError`: it says that the worker pool has failed, not the text (Section 7.1). It is never retried or skipped: as soon as the batch call or a single-text call gets it, the flush rejects with it (no further single-text call is made), nothing from the bucket is written, and the run stops.

   Each failure is reported on stderr as it happens, through `warn` (Section 7.1), one line each:
   - a failed batch call: the language pair, the number of texts, and the failure (the error's message; for a count mismatch, how many results came back for how many texts);
   - a skipped text: the language pair, the feature (type letter + ID), the text (only its first 200 characters if longer), and its own call's failure, in the same form.

   Each language pair gets at most 10 such lines over the whole run, both kinds together. At its next failure, one last line says instead that its further failures are only counted. The summary has every count (Section 5).
3. Drop every skipped text and every blank result, counting each blank result as an "empty result" skip. Write the rest in one statement. If nothing is left, make no write.

```sql
UPDATE features f SET tags = tags || jsonb_build_object($3::text, u.v)
FROM unnest($1::char(1)[], $2::bigint[], $4::text[]) AS u(osm_type, id, v)
WHERE f.osm_type = u.osm_type AND f.osm_id = u.id AND NOT (f.tags ? $3::text);
```

- `$1`: OSM types. Pass exactly the letters `N`, `W` or `R`, which is how `osm2pgsql` stores them; anything else matches nothing.
- `$2`: OSM IDs. `$3`: the one tag key this statement writes (`name:ca`, or `name:ca:x-translit` under `--prefixed`). `$4`: the values.
- `$1` MUST be cast to `char(1)[]`, the column's type (Section 6). With `text[]`, PostgreSQL compares the two sides as text, the `(osm_type, osm_id)` index can no longer be used for the join, and every flush may scan the whole table. The plan's write-side task tests this (Task 13). The read query has the same trap (Section 7, `adapter/postgres`).

**Guard.** `AND NOT (f.tags ? $3::text)` skips every row that already has the key, as a blanket safety net. There is one exception, the unguarded write: the plain `name:sr` value of Section 3.4 step 3. It uses the same statement with that clause removed, because it must be able to replace a wrong-script value. (Section 3.4 step 1 leaves any value with a Latin letter alone, and step 3 first makes sure that a value with Cyrillic letters is kept in `name:sr-Cyrl`; a value with neither, in another script, with no letters at all, or blank, is replaced with no backup.) Every other write keeps the guard, including `name:sr-Cyrl`, `name:sr-Latn:x-translit`, copy-backs and as-is copies.

**One statement writes exactly one tag key, and lists each feature at most once.** This holds for every write, from buckets and from the direct-write queue alike. The reason: when several rows of the `FROM` list match the same target row, `UPDATE … FROM` applies only one of them and does not say which. So a feature listed twice would silently lose one of its writes.
- Buckets satisfy the rule by construction (one key per bucket, at most one entry per feature).
- The direct-write queue can hold several entries for one feature, so it is grouped by key and guard flag (below).
- The write function also rejects any batch that lists a feature twice, as a safety net.
- A side benefit: each statement's affected-row count belongs to exactly one language (Section 5).

**Direct-write queue.** It holds every write that never calls `transliterate()`: Section 3.4 steps 2–3's Serbian values, copy-backs (Section 3.2), and as-is copies (above). There is one entry per write: `{ osmType, osmId, key, value, guarded, countsFor }`. `countsFor` is the language whose summary total the write adds to, and is `null` for the `name:sr-Cyrl` backup.
- It flushes on the same schedule as the buckets, but never as one statement. Entries are grouped by `(key, guarded)`, and each group is written with its own statement of the shape above: guarded groups keep the clause, the unguarded group drops it.
- The guard flag is part of the grouping, so that each statement has a single flag whatever the queue holds. No key is queued both ways today: the only unguarded entry is Section 3.4 step 3's plain `name:sr`, and no other direct write uses that key (step 4's `name:sr` is a fill, in a bucket). Each group lists each feature once, because no feature queues two direct writes with one key.

**Write order (a data-safety rule, not style).** When one flush covers several groups (the every-N-features flush and the final flush always do), the `transliterate()` calls may run at the same time. The writes then go out strictly one at a time, each awaited, in this order:
1. every bucket's statement, in the order the buckets were first filled;
2. the direct-write queue's guarded groups, in any fixed order (e.g. the order their keys first appeared);
3. last of all, the unguarded group.

Why: the unguarded `name:sr` write replaces an existing Cyrillic `name:sr` with Latin text, and the guarded `name:sr-Cyrl` write is where the Cyrillic original is kept. If a run stopped after the overwrite but before the backup, the next run would find a valid Latin `name:sr`, Section 3.4 step 1 would stop there, and the Cyrillic original would be gone for good. With the backup first, stopping between the two is harmless: the next run repeats step 3, the backup write finds its key already present and does nothing, and the overwrite goes through. Two more rules keep this true:
- A feature's direct writes are added to the queue together, and the size threshold is checked only after all of them are in. So a feature's backup and overwrite can never be split across two flushes in the wrong order.
- Statements are sent strictly one at a time (Concurrency, below).

No transaction is needed.

**`--batch-size`** (default 500) bounds the size of one flush per bucket, and of the direct-write queue. It does not bound total memory. It is also the number of features processed between checkpoints.

**Concurrency.**
- `--concurrency` above 1 runs the `transliterate()` calls of a flush on a worker-thread pool. Scanning features and queueing stay single-threaded: only the main thread ever touches the queues.
- Workers only compute and hand their results back. The main thread performs every write. Workers never open a database connection.
- **Database writes are never parallel**: the main thread sends one statement at a time, in the order the engine hands them over, and waits for each to finish. At most one write is in flight, even across different languages or features.
- `core/transliteration-engine` knows nothing about worker threads. Its caller hands it a `transliterate` function: a pool-backed one when `--concurrency` is above 1, the library's own otherwise (Section 7.1).

### 3.4 Serbian output (`name:sr`)

Serbian gets its own section because the library only understands Latin-script Serbian, while real OSM data often writes Serbian in Cyrillic.

**`findSerbianVariant(feature, extraCandidate?)`**, in `core/name-variants`. Of the tags, it looks only at Cyrillic ones (its step 1 below), never for a valid Latin tag: that is `resolveLanguageVariant(feature, 'sr')`'s job. Section 3.1's lookups 1, 3 and 4 call it only after `resolveLanguageVariant(feature, 'sr')` has returned nothing (for lookup 4, the `name:sr` decision's step 1 checks that first). Lookup 2, Tier 2, calls it in any case, because it needs the Cyrillic spelling even next to a valid Latin tag.

A value's **conversion** is `normalizeText(toLatin(value))` (`toLatin` = `SerbianTransliteration.toLatin`), so the text checked is exactly the text returned, and later written or transliterated. `toLatin` can return unnormalized text even for a normalized value, because it passes combining marks through: `о` + U+0301 has no precomposed form, but `o` + U+0301 composes to `ó`, so `Бео́град` gives `Beo` + U+0301 + `grad` (on the installed version, Section 6).

1. Collect candidates exactly as in Section 3.1 item 1, for base `sr` (the same `:` exclusion and blank skip). Keep those that are `isCyrillicScript` (below) **and** whose conversion passes `validateLanguage('sr', …)`. `toLatin` leaves letters outside the Serbian alphabet as they are, so a non-Serbian Cyrillic value comes out in mixed scripts (`toLatin('София')` is `Sofiя`). Such a conversion is never a source and never written; the candidate is dropped as if it were not there.
2. If several remain, apply the shared tie-break (Section 3.1 item 5). It is implemented once, so the two functions can never differ.
3. A winning candidate → return `{ latin: normalizeText(toLatin(winner)), cyrillic: winner }`.
4. Otherwise, if `extraCandidate` is given:
   - it passes `validateLanguage('sr', extraCandidate)` → return `{ latin: extraCandidate }`, with no `cyrillic`;
   - else, if `isCyrillicScript(extraCandidate)` and its conversion passes `validateLanguage('sr', …)` → return `{ latin: normalizeText(toLatin(extraCandidate)), cyrillic: extraCandidate }`.
5. Otherwise return nothing.

So every `.latin` it returns is normalized and passes `validateLanguage('sr', …)`.

**Script tests**, also in `core/name-variants`. Each takes (normalized) text. A "letter" is `\p{L}`.
- `isCyrillicScript(text)`: `true` when the text has at least one letter and every letter is in the Cyrillic script (`\p{Script=Cyrillic}`). It decides what may be *converted* (`findSerbianVariant`, Section 3.4 step 2).
- `hasLatinLetter(text)`: `true` when the text has at least one letter in the Latin script (`\p{Script=Latin}`). It decides what must be *preserved* (Section 3.4 step 1).
- `hasCyrillicLetter(text)`: `true` when the text has at least one letter in the Cyrillic script. It decides what Section 3.4 step 3's overwrite must keep.

Deciding what may be converted is a different question from deciding what must be preserved, so these are separate tests. None of them is `SerbianTransliteration.isCyrillic`. On the installed version (Section 6) that function returns `false` for Cyrillic letters outside the Serbian alphabet (`isCyrillic('Яя')`), so text it rejects would not be protected. It also returns `true` for mixed text (`isCyrillic('Бачка Топола / Topolya')`), so the whole bilingual string, Hungarian part included, would be converted into `name:sr`. A modifier letter such as the ʻokina (U+02BB, `\p{Lm}`, script Common) is a letter but not a Latin one. So `ʻŌmaʻo` has a Latin letter (`Ō`) even though not all its letters are Latin. A test requiring every letter to be Latin would miss it.

**The `name:sr` decision**, made for every feature.
- Steps 1–3 depend only on the feature's own tags and its region, not on Section 3.2's result. Only step 4 uses that result, and it produces nothing when there is none.
- Whenever step 2 finds a value, Section 3.2 has a primary source, so a whole-feature skip gets nothing from this section:
  - When step 2 passed `name`, Tier 1 makes the same `findSerbianVariant(feature, name)` call (attempt (b) or (c), Section 3.2), unless `L`'s own tags gave the source first (`name:hu` in a `hu;sr` region). So when `name:sr` is written from the bare `name`, the primary source is that same value, with that one exception.
  - When step 2 did not pass `name`, its value comes from a Cyrillic `name:sr*` tag, which Tier 4 can use too (Section 3.1, Serbian lookup 3): if no earlier tier finds a source, Tier 4 does.
- If `--target-langs` is given and leaves out `sr`, this section produces nothing for any feature: no `name:sr`, `name:sr-Cyrl` or `name:sr-Latn:x-translit` write, and no `(…, 'sr')` fill. Nothing else depends on its outcome (Section 3.5 never looks at Serbian), so the steps need not even run.

Otherwise:

1. **Already done** → produce nothing and stop, when any of these holds:
   - `resolveLanguageVariant(feature, 'sr')` returns a value (an existing `name:sr*` tag is already valid Latin);
   - some candidate collected as in Section 3.1 item 1 for base `sr` has a Latin letter (`hasLatinLetter`, above), even though it fails `validateLanguage('sr', …)`. A human Latin-script spelling the library does not accept (`name:sr=Montréal`, next to `name:sr-Cyrl=Монреал`; `name:sr=ʻŌmaʻo`) is still Serbian Latin, and must never be replaced by a conversion (`Monreal`). A value that mixes Latin with another script (`Бачка Топола / Topolya`, `Sofiя`) is ambiguous, and it is left untouched too. Neither is a source: Section 3.1's lookups still see only what `resolveLanguageVariant` and `findSerbianVariant` return;
   - the feature has `name:sr-Latn:x-translit`, whether or not `--prefixed` is given. This has to be checked explicitly, because `resolveLanguageVariant` never sees `:x-translit` keys (Section 3.1). It is the same idea as Section 3.3's explicit `name:T:x-translit` check.
2. **Look for a Serbian value.** Call `findSerbianVariant(feature, name)` only when ALL of these hold; otherwise call `findSerbianVariant(feature)`:
   - the feature has a `name`;
   - `sr` is in the region's `default_language` list, cleaned up exactly as Tier 1 cleans it (split on `;`, trim and lower-case each item, strip suffixes). The region and raw value are the same ones Tier 1 uses: the feature's own tag when it qualifies as its own region, otherwise the shared once-per-feature `core/boundary-index` result. They are not taken from Section 3.2's result. (The country fallback does not count as a region.)
   - either the region is single-language (Section 3.2, Tier 1: the list names only `sr`), or `isCyrillicScript(name)` is true. A bilingual `name` such as `Бачка Топола / Topolya` is not `isCyrillicScript`, so in a multilingual region it is not passed. Step 4 decides `sr` for it.

   Why the last condition: in a multilingual region (`hu;sr`, `sr;hu`, `rue;sr`) a Latin `name` could be in any of the listed languages, and its position in the list doesn't say which, so copying it into `name:sr` could write a wrong-language value. This is the same rule Tier 1 follows: in a multilingual region, neither attempt (b) nor attempt (c) takes a Latin `name`. When the feature's tags give a known source (`name:hu` through Tier 1's attempt (a), say), step 4 fills `sr` from it. When the source is Tier 3's guess, Latin-script for a Latin `name`, `sr` gets nothing (step 4): copying `name` would make the very claim this condition avoids. A Cyrillic `name` next to Latin-script region languages is a strong sign of Serbian (script evidence, not list order), so it is passed wherever `sr` stands in the list. Tier 1 takes `name` as Serbian under exactly the same conditions (Section 3.2: attempt (b) when `sr` is `L`, attempt (c) when it comes later), and that keeps `name:sr` and the primary source in agreement (above). The two must never drift apart: the region clean-up and this condition are implemented once, and Tier 1 and this step both call that code (Section 7, `core/language-resolver`). Known limit, accepted: when another Cyrillic-script language is also in the list (e.g. `mk;sr`), a Cyrillic `name` in that language is converted into `name:sr` too, with the original kept in `name:sr-Cyrl`, as long as its conversion is valid Serbian Latin (step 4 of `findSerbianVariant`). Tier 1 then takes it as the Serbian source as well.
3. **Write the value found**, as-is (no `transliterate()` call), as direct writes. Every value written here (`latin`, and `cyrillic` for the backup) first goes through `normalizeText`, as for the copy-back:
   - **Without `--prefixed`**:
     1. If a `cyrillic` field is present: a guarded `name:sr-Cyrl` = `cyrillic` (the backup; `countsFor` `null`).
     2. Then an unguarded `name:sr` = `latin` (the overwrite; `countsFor` `sr`).
     The backup must reach the database before the overwrite. List it first; Section 3.3's write order is what guarantees it.

     **Nothing may be lost to the overwrite.** Check this before producing any entry. If the feature's `name:sr` value has any Cyrillic letter (`hasCyrillicLetter`, whether or not it is Serbian or convertible: `Яя` counts), call it `old`. `old` must survive in `name:sr-Cyrl`. Let `kept` be what `name:sr-Cyrl` will hold afterwards: its current value if the feature has that key at all (whatever the value, even a blank one, since the guard only asks whether the key exists), otherwise the `cyrillic` field the backup is about to store. When there is neither (no `name:sr-Cyrl` key, and a value found with no `cyrillic` field, i.e. a Latin bare `name`), there is no `kept`: nothing would hold `old` afterwards.
     - If there is no `kept`, or `normalizeText(kept)` ≠ `normalizeText(old)`, the overwrite would destroy Cyrillic text that is kept nowhere. Produce **no entry at all** from this step (neither backup nor overwrite) and leave `name:sr` and `name:sr-Cyrl` exactly as they are. Nothing is reported for it, as for any guarded write that changes no row.
     - When there is no `old` (no `name:sr` tag, or its value has no Cyrillic letter), there is nothing to protect: produce the entries above (only the overwrite when there is no `cyrillic` field).

     The check covers Cyrillic text only. A `name:sr` with any Latin letter never gets here (step 1 stops first). A `name:sr` value with neither Latin nor Cyrillic letters (another script such as Greek, a value with no letters, or a blank value) is overwritten with no backup. That is intended: it is exactly the wrong-script value the unguarded write exists to replace. Examples: `name:sr=Яя` next to `name:sr-Cyrl=Јаја`. `Јаја` converts to `Jaja`, but `kept` (`Јаја`) ≠ `old` (`Яя`), so no entry is produced and `Яя` stays. And in a region with `default_language=sr`: `name=Beograd`, `name:sr=Яя`, no `name:sr-Cyrl`. `Яя` is dropped as a candidate (its conversion is not valid Serbian Latin), so step 2 finds `Beograd`, with no `cyrillic` field. There is no `kept`, so no entry is produced and `Яя` stays.
   - **With `--prefixed`**: only a guarded `name:sr-Latn:x-translit` = `latin` (`countsFor` `sr`). `name:sr` is never touched, so there is no backup and no check.

   Step 1 rules out a key that is already correctly filled, and the check rules out losing Cyrillic text, so the unguarded write is safe. The guards on the other entries are a backstop, not the primary check.
4. **Fallback fill.** When step 2's call returned nothing (this includes a Latin `name` that step 2 deliberately did not pass), and Section 3.2 found a primary source:
   - Produce an ordinary fill from the primary source's language and text. (That is the source Section 3.5 gives every Latin-script target anyway, since its map never holds a Latin-script entry taken from a tag.) It goes into the `(from, 'sr')` bucket with the ordinary guarded write, not step 3's unguarded one.
   - Key: `name:sr`, or `name:sr-Latn:x-translit` under `--prefixed` (not the generic `name:<lang>:x-translit`).
   - With no primary source (a whole-feature skip), step 4 produces nothing, and steps 1–3 have produced nothing either (above): the feature gets nothing from this section.

   Even with a primary source, step 4 produces nothing in two cases. They never apply together:
   - **The primary source is itself `sr`, and was not detected.** This can happen through the country fallback (e.g. `rs`) when no region language was found at all, so step 2 did not pass `name`. Produce nothing: `transliterate()` refuses `from === to`, and writing the source into `name:sr` would be the copy-back that the country fallback never makes (`sr` is one of the five re-spelling languages, so a `name:sr` holding the source text, `name` or its Latin conversion, would claim `name` is Serbian: Section 3.3, "Country source language").
   - **The primary source is detected and Latin-script.** Produce nothing, neither a fill nor a direct write: the same rule as for `az`, `lt`, `lv` and `sq` (Section 3.3, "Detected source language"). A fill would re-spell `name` by a guessed pronunciation, and a copy, `name:sr = name`, would claim that `name` is Serbian. This includes a detected `sr` (the library's `sr` is Latin-script), which gets no copy of its own, like any detected language in the five: Croatian `Đakovo`, detected as `sr`, gets no `name:sr`.

### 3.5 Per-script source selection

Section 3.3 doesn't always transliterate from the primary source. For a non-Latin target script, it uses an existing tag in that same script when the feature has one: same-script languages share more orthographic conventions with each other, so this gives better results.

**The Latin script never takes its source from a tag**, so every Latin-script target is filled from the primary source. In a non-Latin region, a feature's Latin-script tags (typically `name:en`, `name:de`) are usually romanizations or exonyms; with `established`, filling `fr` or `pl` from one would just copy the English or German form. The native-script primary, through the library's cross-script rules (`ru`→`fr`), gives each Latin-script language its own established form.

**The map** is built once per feature, and only when there is a primary source. It is built from the feature's tags before this run's fills are written; fills produced later in the same run never feed back into it.
1. The primary source's own script (`languages[primary.language].script`) maps to the primary source itself. Nothing else can win that script.
2. Go through the other languages of the 52 *whose script is not `'Latn'`*, in Tier 4 order. If `resolveLanguageVariant(feature, code)` returns a value, and that language's script has no entry yet, map the script to that language and its value. So the first present language in Tier 4 order wins each script. Latin-script languages are never added, Serbian included, so nothing Section 3.4 finds ever enters the map.
3. A language whose only presence is a marker does not count as present (it is machine output).

**Lookup for a target `T`**: if the map has an entry for `languages[T].script`, fill from it. Otherwise fill from the primary source; that is always the case for a Latin-script `T` when the primary source is not Latin. For a detected Latin-script primary source, the five re-spelling targets get nothing instead, and the detected language itself gets an as-is copy when it is outside the five (Section 3.3). A country-chosen Latin-script source language outside the five gets one too (Section 3.3, "Country source language").

Example: `name=Ярославль`, `name:ru=Ярославль`, `name:en=Yaroslavl`, `name:de=Jaroslawl`, in a region with `default_language=ru`. The primary source is `ru`. `fr` and `pl` are filled from `ru`, not from `en` or `de`; `uk` and `bg` are filled from `ru` as well (rule 1). Without the Latin rule, the Latin script would go to `de` (the first Latin-script tag in Tier 4 order), and `name:fr` would simply be a copy of the German exonym.

## 4. Feature Scope

**Named**: the feature has a `name` key, or any key that starts with `name:`, or both. This is a plain test of which keys are present: `name:etymology` or `name:left` count just like `name:fr`, and a blank value counts too. A feature that is in scope only because of such a tag ends up as a whole-feature skip.

`key=*` below means "the key is present, with any value". In scope by default: named features with at least one of these:
- `place=*`
- `boundary=administrative` (this exact value; other `boundary` values don't qualify)
- `natural=*` (includes peaks and water bodies such as `natural=water` + `water=lake`)
- `highway=*` (all roads and paths)
- `waterway=*`, and relations tagged `type=waterway` even without a `waterway` tag (both the river's ways and its relation are processed)
- `historic=*`
- `leisure=*`
- `man_made=*`
- `aeroway=*`, `railway=*`

Only with `--include-poi`: `amenity=*`, `shop=*`, `tourism=*`, `office=*`, `craft=*`, `healthcare=*`. The flag matters only for features whose sole qualifying tag is a POI class: a feature that also matches a default class (e.g. `historic=monument` + `tourism=attraction`) is in scope regardless of the flag.

The list is closed, not illustrative. The import config (plan Task 9) imports only `type=multipolygon`, `type=boundary` and `type=waterway` relations, so every other kind of relation is never in the database and never in scope, whatever its tags. Disputed or contested territories get no special handling.

## 5. CLI

A single command, no subcommands:

| Flag | Purpose | Default |
|---|---|---|
| `--db-url <connection-string>` | PostgreSQL connection string | required |
| `--nominatim-url <url>` | Base URL of the self-hosted Nominatim instance | required |
| `--include-poi` | Also process POI classes (Section 4) | off |
| `--target-langs <comma-separated list>` | Restrict output to a subset of the 52 | all 52 |
| `--prefixed` | Write `name:<lang>:x-translit` instead of `name:<lang>` | off |
| `--batch-size <n>` | Entries per bucket, and in the direct-write queue, before flushing (Section 3.3); also the number of features between checkpoints (Section 3) | 500 |
| `--concurrency <n>` | Worker threads for transliteration only; database writes are always one at a time (Section 3.3). `1` = no worker threads | `os.availableParallelism()` |
| `--help` | Print a short usage of these flags and exit immediately, before any flag validation | — |

**`--target-langs`**: base codes separated by commas, e.g. `fr,de,sr`.
- Normalize before doing anything else with it: trim and lower-case each item, drop repeated codes, sort alphabetically.
- An empty list, or any item that isn't one of the 52 (including a code with a suffix, such as `sr-Cyrl`), is a startup error that names the offending item(s). The tool stops before touching the database.
- Only the normalized list is used afterwards, and it is what the checkpoint stores and compares. So `fr,de`, `de,fr` and `de, fr,fr` are the same setting.
- A list that names all 52 counts as not giving the flag at all (both mean "all 52"), so a run started one way can be resumed the other way.

**Other validation, errors and exit codes.**
- `--batch-size` and `--concurrency` must be whole numbers of at least 1. Anything else (`0`, a negative number, a decimal, text) is a startup error that names the flag, before the database is touched.
- Unknown flags and stray positional arguments are errors.
- Error messages go to stderr.
- Exit code 0 after a clean finish and after `--help`. Exit code 1 after any error: invalid flags, a flag mismatch with the saved checkpoint, or any failure that stops the run (Section 3). Skips never change the exit code: a run that skipped names for transliteration errors still finishes cleanly (Section 3, "Failures").

**End-of-run summary** (stdout):
- **Names filled per language.** Each total is the sum of the actual affected-row counts of that language's statements, not the number of entries queued or attempted. A guarded write can silently skip a row whose key was filled in the meantime, e.g. by an interrupted run's flush that succeeded after its last checkpoint.
  - This includes `sr` (from `name:sr` / `name:sr-Latn:x-translit`), copy-backs, and as-is copies, each under its own language and added to that language's fills.
  - The `name:sr-Cyrl` backup counts for nothing: it preserves a value, it doesn't fill a language.
  - Every statement writes one key, so each statement's count goes to exactly one language (a bucket's `toLanguage`, a direct-write group's `countsFor`).
- **Skips per reason**: failed validation; no usable source (whole-feature skip: such a feature gets no write at all, Section 3.3); empty transliteration result (the call worked but gave nothing to write, Section 3.3); transliteration error (the text's own `transliterate()` call failed, Section 3.3). Transliteration errors are also listed per language pair (e.g. `zh → ka: 3`), only if there are any: those are the pairs to look at in the library.
- **Only if there are any**: the administrative entries ignored for lacking an OSM ID or a usable `admin_level`, per `admin_level` (Section 7.1 step 3); and, under the name "country", the features for which no country boundary could be read (Section 7.1 step 5).
- Skips are not logged one by one during the run, except transliteration errors: each is reported on stderr as it happens (Section 3.3, at most 10 lines per language pair). Otherwise only these counts are reported.
- The counters live in memory only, not in the checkpoint. After a resumed run, the summary covers only the work done since the resume, and says so at the top.

## 6. Architecture & Tech Stack

- **Language**: TypeScript 6 (`typescript@6`), not 7: with TypeScript 7, tsdown warns that its support is still experimental. Neither tsdown nor vitest checks types, so type checking is its own step: `tsc`, run as `npm run typecheck` (plan Task 1).
- **Runtime**: Node.js 22.18+, ESM. 22.18 is the oldest supported version, the one `package.json`'s `engines` asks for; nothing in the design needs a feature that first appeared in 22.18.
- **osm2pgsql ≥ 1.8.0** is a hard minimum: the `create_index` option of the flex `ids` setting and the table-level `indexes` setting (schema contract below) both first appeared in 1.8.0.
- **`TESTED_WITH.md`** (repository root; written in plan Task 10 and updated whenever something changes) records the exact versions the tool is built and tested against: Node.js, osm2pgsql, PostgreSQL, PostGIS, GEOS and Nominatim, plus the import style Nominatim was built with. PostGIS and GEOS matter because they decide what `ST_IsValid` treats as a broken shape, for which no point is computed (Section 7, `adapter/postgres`).
- **Nominatim is pinned** to the version recorded there. `adapter/nominatim` reads the output of `/details`, which Nominatim documents as a debugging endpoint whose output may change between versions. Another version is acceptable only once the plan's contract test (Task 11) passes on it; the new version is then recorded. There is deliberately no startup version check: a changed output format makes the next request fail loudly through Section 7.1's normal-reply rules.
- **Nominatim must be imported with the `extratags` style.** Tier 1 relies on each boundary's `default_language` coming back in the `extratags` of `/lookup?…&extratags=1`, and that style keeps most OSM tags there. With a style that doesn't keep it, nothing fails: the tool silently never finds a region and falls back to the country table and the later tiers. The style is recorded in `TESTED_WITH.md`; plan Tasks 10 and 11 check it.
- **CLI argument parsing**: Node's built-in `util.parseArgs`; no CLI framework.
- **HTTP**: Node's built-in `fetch`; no HTTP client.
- **Database**: the `pg` package. PostGIS must be enabled before the `osm2pgsql` import (the import creates the geometry column); the read query later uses `ST_IsValid` and `ST_PointOnSurface`.
- **Database schema contract**: a single table, `features`, produced by an `osm2pgsql` flex import. The flex config is in the plan (Task 9, `import/features.lua`, which also ships in the published package). This spec depends only on the table's shape, not on how it is produced:
  - `osm_type char(1)` (one of `N`/`W`/`R`), `osm_id bigint`, `tags jsonb`, and `geom geometry` with a declared SRID of **4326** (plain longitude/latitude, set with `projection = 4326` in the config; not the flex default 3857). The point Nominatim needs is then read directly, with no `ST_Transform`.
  - Why not 3857: for every non-point geometry column whose SRID is not 4326, `osm2pgsql` (1.8.0; the same code is still in 2.3.1) puts a `BEFORE INSERT OR UPDATE` trigger on the table for the import that silently drops the whole row when `ST_IsValid(geom)` is false (under `--slim --drop` it is removed afterwards, but the rows are already gone). A ring that osm2pgsql built and that is valid in 4326 can become self-intersecting after projection to 3857, so the feature, tags and all, would vanish from `features`. In 4326 that trigger is not created, and a broken shape is the read query's business (Section 7, `adapter/postgres`). Plan Task 10's smoke test imports such a ring and checks that the row survives.
  - `geom` may be NULL: `osm2pgsql` leaves it NULL when it can't build the shape (e.g. a relation whose member ways the extract cuts off, or a closed way whose outline crosses itself). The config deliberately keeps such rows, because they may be boundary relations carrying their own `default_language`.
  - Every feature in the extract that the config imports is a row. No import step may drop a row because of its geometry.
  - A closed way is stored as a polygon only when it is an area. An explicit `area=yes` or `area=no` decides first. Without one, tag rules decide: roads, railways, rivers and other linear classes stay lines, and every other in-scope class is an area (the rules are in plan Task 9). This matters because the point sent to Nominatim must lie on the feature itself. A closed railway loop stored as a polygon would get a point in the middle of the loop, off the track, and a boundary inside the loop could then decide its language. An area stored as a line is the smaller error: its point still lies on the feature, but on its outline.
  - The table's only index is on `(osm_type, osm_id)`, forced with `create_index = 'always'`, so lookups and the batched `UPDATE` don't scan the whole table. Without that option the index is only built when the import is kept for updates (`--slim` without `--drop`). The plan imports with `--slim --drop`: `--slim` so that the import also fits on a machine with little RAM, `--drop` so that osm2pgsql's working tables don't stay behind.
  - osm2pgsql's default GIST index on `geom` is switched off (`indexes = {}`). Nothing searches by shape (`adapter/postgres` computes one point per row), so that index would only cost import time, disk space, and work on every `UPDATE`.
- **Transliteration**: `transliterate-any-to-any` (Section 1).
- **Serbian Cyrillic→Latin**: `@baxvis/serbian-transliteration`, for `SerbianTransliteration.toLatin` only (Sections 3.1 and 3.4). Its `isCyrillic` is not used. The script tests are the tool's own (Section 3.4, "Script tests"). Results of this package quoted "on the installed version" were observed with 1.0.0.
- **Text normalization** (`core/normalize`):
  - `normalizeText(text)`: Unicode NFC + trim leading/trailing whitespace. Applied to every `name` and `name:<tag>` value as it is read, and to every Serbian conversion (Section 3.4), before any check (Section 3, "Normalized on reading"), and again, as a no-op safety net, in the engine's normalization of each fill's text (Section 3.3). Also used on the values Section 3.4 step 3 writes, and by its "nothing may be lost" comparison.
  - `normalizeForComparison(text)`: `normalizeText` + `.toLowerCase()`. Used only for comparisons (Section 3.1's tie-break, Tier 2), never on text sent to `transliterate()`, since lowercasing would change it.
- **Build**: [`tsdown`](https://github.com/rolldown/tsdown), with three *named* entries (plan Tasks 1 and 17), so that the built files sit flat in `dist/`: `dist/index.mjs` (library), `dist/cli.mjs` (executable) and `dist/transliteration-worker.mjs` (worker), plus shared chunks next to them. These are the names tsdown 0.23 produces; note `.mjs`. With a plain list of files instead of names, tsdown keeps the source folders, and the worker would land in `dist/adapter/`, where the pool's default path cannot find it.
- **Testing**: [`vitest`](https://vitest.dev).
  - `core/` is pure functions over plain objects, so it is unit-tested with no setup or teardown.
  - `adapter/postgres` is integration-tested against a disposable database built from the plan's `test/setup.sql` (a smoke test checks that file against a real `osm2pgsql` import, plan Task 10).
  - Tests that need the built files in `dist/` (the worker-pool tests and the CLI's two child-process tests) run only after a build, as integration tests (plan Tasks 1, 15, 17).
- **Library exports** (`src/index.ts`):
  - `planFeature` (Section 7.1): a single pure function that runs Section 3's whole per-feature algorithm. It takes a feature; its already-resolved location (boundary chain, possibly empty; country code, possibly absent); and the two options that change its output (`--prefixed`, `--target-langs`). It returns the fills, the direct writes, and the whole-feature-skip flag. It queues nothing and touches no database, network or state.
  - The types `Feature`, `FeatureLocation`, `BoundaryChainItem`, `PipelineOptions`, `PipelineResult`, `Fill` and `DirectWrite`, each exactly as in Section 7.1.
  - Its fills are *before* Section 3.3's script check, which belongs to the non-public engine. A library user who wants only the fills that would really be queued must filter them with `validateLanguage(fill.fromLanguage, fill.text)`.
  - `adapter/postgres`, `adapter/nominatim` and `adapter/transliteration-pool` are not part of the public surface; the CLI is their only consumer.

## 7. Module Breakdown

What each module owns. The algorithms are in Section 3; the shapes passed between modules are in Section 7.1.

- **`core/normalize`**: `normalizeText` and `normalizeForComparison` (Section 6). Pure, with no other dependencies. Used by `core/name-variants`, `core/language-resolver`, `core/gap-analyzer` (Section 3.4 step 3's values and check) and `core/transliteration-engine`.
- **`core/boundary-index`**: a small pure function. It walks the chain and returns the first `defaultLanguage` that is not blank, as raw tag text: not split, trimmed, lower-cased or stripped. It has no cache of its own (`adapter/nominatim` caches the lookups). It is called once per feature (by `planFeature`), and its result goes to both `core/language-resolver` (Tier 1) and `core/gap-analyzer` (Section 3.4 step 2); neither of those calls it itself.
- **`core/country-languages`**: the country table (Section 3.2), plus a lookup that returns nothing for a missing or unknown code. Plain data, built once from CLDR (plan Task 5), never fetched at run time. Used only by `core/language-resolver`.
- **`core/name-variants`**: `resolveLanguageVariant` (Section 3.1), `findSerbianVariant` (Section 3.4), and the tie-break they share.
- **`core/language-resolver`**: Section 3.2 in full, all four tiers. It takes the feature, `core/boundary-index`'s result and the feature's `countryCode`, and uses `core/country-languages`, `core/name-variants` and the library's `detectLanguage` (its errors caught). It returns `{ language, text, sourceKind }`, or nothing for a whole-feature skip. It is pure and keeps no counter; the caller counts. It also exports, for `core/gap-analyzer`, the code that Tier 1 and Section 3.4 step 2 share: the region clean-up (`L`, the cleaned list, the single-language test) and the test for taking the bare `name` as Serbian. There is one implementation, so the two can never disagree (Section 3.4 step 2).
- **`core/gap-analyzer`**: works out everything that should be written for one feature and returns it as plain data, fills and direct writes. It queues nothing. Its five jobs:
  1. the targets the feature is missing (Section 3.3), using `core/name-variants` to see what is present;
  2. the `name:sr` decision (Section 3.4), kept outside that per-language loop; it produces nothing when `--target-langs` leaves out `sr`. For step 2's region check it takes the region's raw `default_language` (the feature's own tag when it qualifies as its own region, otherwise the shared `core/boundary-index` result; it never calls `core/boundary-index` itself). It cleans the value up and decides whether to pass `name` with the code `core/language-resolver` exports for this (the code Tier 1 runs), never with a copy of the rule, and without relying on `core/language-resolver`'s return value;
  3. the copy-back write (Section 3.2), as a guarded direct write, never beside an existing `name:L:x-translit` marker;
  4. the per-script source map (Section 3.5), used for every fill except Section 3.4 step 4's `sr` fill, which always uses the primary source; and, for a detected Latin-script source, nothing at all for `az`, `lt`, `lv`, `sq` and `sr` (Section 3.3, Section 3.4 step 4), and the as-is copy into the detected language itself when it is outside those five, as a guarded direct write; and, for a country-chosen source from the bare `name`, the as-is copy into its language when that is Latin-script and outside the five (Section 3.3, "Country source language");
  5. every final tag key (including the `--prefixed` variants and Serbian's special keys), and each direct write's `countsFor`.
- **`core/transliteration-engine`**: all the stateful parts of Section 3.3, applied to `planFeature`'s results: `normalizeText` on each fill's text; the `validateLanguage` check, once per fill when it is handed in (never at flush time), each failure counted; the buckets (the step-4 `(…, 'sr')` bucket included) and the direct-write queue; the two size-based flush triggers (the every-`--batch-size`-features flush is `cli`'s call to flush everything); result checks, the one-text-at-a-time retry of a failed batch, transliteration-error skips and their reports, empty-result drops; grouping by key and guard flag; write order; strictly sequential `write` calls. No database or worker code: `transliterate`, `write` and `warn` are injected (Section 7.1). It exports `TransliteratorUnavailableError`, the error an injected `transliterate` rejects with when it can no longer work at all (Section 7.1). It credits each `write`'s row count to its language and reports the totals and skip counts (validation; empty result; transliteration error, per language pair).
- **`adapter/postgres`**:
  - **Read**: the in-scope features (Section 4), in Section 3's order, in pages, resumable from a saved position. Each row carries a point for Nominatim (a point feature's own point, a point on a line, or a point inside a shape). `geom` is already in 4326. The point is computed inline in the query as:
    ```sql
    CASE WHEN ST_IsValid(geom) THEN
      CASE
        WHEN ST_XMax(geom) - ST_XMin(geom) <= 180 THEN ST_PointOnSurface(geom)
        WHEN ST_XMax(ST_ShiftLongitude(geom)) - ST_XMin(ST_ShiftLongitude(geom)) <= 180
             AND ST_IsValid(ST_ShiftLongitude(geom))
          THEN ST_WrapX(ST_PointOnSurface(ST_ShiftLongitude(geom)), 180, -360)
        ELSE ST_PointOnSurface(geom)
      END
    END
    ```
    - The `ST_IsValid` guard is needed because on some PostGIS/GEOS versions `ST_PointOnSurface` raises an error on a broken shape instead of returning NULL (the plan tests this). A NULL `geom`, a NULL point or a broken shape must never fail the read or drop the feature: the row is returned with `lat` and `lon` null.
    - **The antimeridian.** PostGIS treats 4326 coordinates as a plane. OSM's convention is to split shapes at ±180°, but a polygon mapped across that line without a split is read the long way round the world. For a valid rectangle between 179°E and 179°W at 16–18°S, the plain `ST_PointOnSurface` gives `0 -17` (GEOS 3.11), on the other side of the world, where another country's boundary could decide the feature's language. So for a shape wider than 180° of longitude, the point is computed on `ST_ShiftLongitude(geom)` instead, where the negative longitudes are moved up by 360 and such a shape is continuous. `ST_WrapX(…, 180, -360)` then moves the point back into −180..180 (here `180 -17`).
    - The shifted shape is used only when it is at most 180° wide and valid. Otherwise the plain point stays. A shape split correctly at ±180° (Russia, Fiji) already gets a plain point on itself, and once shifted its parts share an edge along 180°, so the shifted shape is invalid. A near-global shape, wider than 180° in both ranges, also keeps its plain point.
    - On a line, `ST_PointOnSurface` always returns one of the line's own vertices, so a line is never misplaced, shifted or not. `CASE` evaluates only the branch it needs, so `ST_ShiftLongitude` runs only for the few shapes wider than 180°.
  - **Paging**: keyset pagination. Each page is its own short query, `WHERE (osm_type, osm_id) > ($1, $2) … ORDER BY osm_type, osm_id LIMIT …`. Never use a server-side cursor: it keeps one transaction open for the whole run while the tool rewrites millions of the rows it reads, so PostgreSQL could not clean up the old row versions. `$1` is left untyped or cast to `char(1)`, never to `text`: with a `text` cast PostgreSQL can use the `(osm_type, osm_id)` index only as a filter, not to jump to the position, so every page, and every resumed run, would start again from the table's first row (plan Task 12 tests this).
  - **`write(batch)`** (Section 7.1): the Section 3.3 statement, one tag key per call, guarded unless `guarded` is `false` (only the plain `name:sr` write). It returns the number of rows the statement actually changed, and rejects a batch that lists the same feature twice. If the database rejects the statement, it rethrows the error with the tag key and the number of entries put in front of the message. It writes exactly the key it is given; it has no `--prefixed` logic.
  - **`findCountryBoundary(countryCode)`** (Section 7.1 step 5): the country's boundary relation in `features`, found from its tags alone. It is one short query:
    ```sql
    SELECT osm_id, tags->>'default_language' AS default_language
    FROM features
    WHERE osm_type = 'R'
      AND tags->>'boundary' = 'administrative'
      AND btrim(tags->>'admin_level') = '2'
      AND (upper(btrim(tags->>'ISO3166-1:alpha2')) = $1 OR upper(btrim(tags->>'ISO3166-1')) = $1)
    ORDER BY osm_id
    LIMIT 1;
    ```
    The function trims and upper-cases the code it is given (`adapter/nominatim` passes it lower-case) and sends the result as `$1`. It returns `{ id: 'R' + osm_id, defaultLanguage? }`, where `defaultLanguage` is the raw tag text, left out when the tag is missing. It returns nothing when no row matches. When several rows match, the lowest ID wins, so the answer depends only on the code and the imported table, never on a feature's coordinates or on processing order. The row's `geom` does not matter: a relation that the extract cuts off is kept with a NULL `geom` (Section 6) and still found. `osm_type = 'R'` limits the scan to the relations' range of the `(osm_type, osm_id)` index. `adapter/nominatim` calls it at most once per country code per run (Section 7.1 step 5). The tool never writes these tags, so the answer stays the same for the whole run.
  - **Checkpoint table** `osm_transliterator_checkpoint`: create, read (saved position and flags), overwrite, delete (Section 3). Its exact definition is in the plan (Task 13), and the database itself enforces that it never holds more than one row. This table is the only object the tool ever creates in the database. Apart from the index that comes with its primary key, the tool creates no indexes, functions, views or temporary tables.
  - IDs read from `bigint` columns (features and checkpoint) are returned as numbers (Section 7.1).
  - It offers `close()` for its connection pool; `cli` calls it when the run ends, whether it finished or failed.
- **`adapter/nominatim`**: builds each feature's `{ chain, countryCode? }` exactly as in Section 7.1 (`/reverse` at `zoom=15&layer=address`, `/details`, the country step, `/lookup`). The chain feeds `core/boundary-index`; the country code feeds Tier 1's country fallback. For the country step it is handed a `findCountryBoundary` function when it is created. `cli` passes `adapter/postgres`'s; unit tests pass a fake. It owns its caches (`place_id` → `/details` data; boundary `id` → `default_language`; `country_code` → country boundary or "none", both outcomes), the only caches in this part of the pipeline. Only step 1's `/reverse` runs for every feature; every other call is cached. It offers its counts (ignored entries per `admin_level`; "country") to `cli`. Never called for a feature without coordinates (`cli` skips the call).
- **`adapter/transliteration-pool`** (with its worker file, `adapter/transliteration-worker`): used only when `--concurrency` is above 1.
  - Runs `transliterate()` calls on a pool of that many worker threads, and exposes a function with the same signature as the library's `transliterate`, which `cli` hands to the engine in its place (Section 7.1).
  - Takes an optional `workerPath`. By default it uses the built worker file, `transliteration-worker.mjs`, next to the file that is running (in the built `dist/` folder; Section 6's named tsdown entries put it there). Tests run the pool from `src/`, so they pass the path of the built file explicitly (plan Task 17).
  - Offers `close()` to shut the workers down; `cli` calls it when the run ends, whether it finished or failed.
  - Tells a failing text from a failing worker. An error the library throws inside a worker is caught there and passed on as an ordinary error with the library's message, as the library's own `transliterate` would throw it; the worker goes on working. A worker that fails itself (it crashes, exits, or cannot be started, e.g. because its file is missing) makes the function reject the calls that worker was running, and every later call, with a `TransliteratorUnavailableError` (exported by `core/transliteration-engine`) that says a worker failed and carries what Node reported (the worker's error, or its exit code). The pool never replaces a failed worker: the run stops (Section 3, "Failures"), and a restart starts a new pool.
  - Workers only compute: they never open a database connection or touch a queue. The module stays outside `core/`, which knows nothing about worker threads.
- **`cli`**: two files, so that tests can import the code without starting the program.
  - `src/cli.ts` is only the entry file, the one `package.json`'s `bin` points to once built. Its whole content: the `#!/usr/bin/env node` line, an import of `main` from `./main`, and a call to `main()`.
  - `src/main.ts` exports `run`, `main`, the flag parser and `formatSummary`, and does nothing when imported. Tests import this file, never the entry file.
  - Flag parsing uses `util.parseArgs`, including the `--target-langs` normalization (Section 5).
  - `main()` only parses the arguments, builds the real `deps`, calls `run`, prints the summary or the error, closes the database pool and any worker pool it created (whether `run` finished or failed), and sets the exit code.
  - `run(options, deps)`: everything the run talks to (the Nominatim adapter, the Postgres adapter, the source of the `transliterate` function, and the `warn` function, which prints a line on stderr) arrives in `deps`, so tests can replace it. `run`:
    - makes sure the checkpoint table exists before reading it, and compares this run's flags with a saved checkpoint's (Section 3), without implementing the table's SQL itself;
    - creates the engine with the real `write`, the right `transliterate` (the library's own at `--concurrency` 1, a pool-backed one above 1) and `warn`;
    - for each feature: skips the Nominatim call when the feature has no coordinates (using `{ chain: [] }`), calls `planFeature`, counts whole-feature skips, and hands the result to the engine;
    - puts the feature's type letter and ID in front of the message of any error that the Nominatim call or `planFeature` throws for it. Errors that come out of the engine (a failed database write, a failed worker pool) are left as they are: they already say what failed, and they can concern many features;
    - decides when to flush and checkpoint: every `--batch-size` features and once at the end, each time one full flush of every bucket and the direct-write queue, completed before the checkpoint is saved. After a clean finish it deletes the checkpoint;
    - produces the summary (Section 5) from the engine's totals and skip counts, the loop's whole-feature-skip count, and the Nominatim adapter's counts of ignored boundary entries and of features without a country boundary.
  - On any failure: the error goes to stderr, the checkpoint row stays as the last successful flush left it, and the exit code is 1.

Everything under `core/` works on plain `{ osmType, osmId, tags }` objects and is fully unit-testable without a database. It never needs coordinates: the read query's `lat`/`lon` are used only to decide whether and where to call `adapter/nominatim`. It knows nothing about worker threads or SQL either, since `transliterate` and `write` are handed to the engine from outside. Only `adapter/postgres` and `adapter/nominatim` talk to external services.

### 7.1 Interfaces between modules

These are the exact shapes the modules hand to each other. Where Sections 3.2–3.5 say the algorithm "queues" a fill or a write, `planFeature` *returns* it, and `core/transliteration-engine` does the actual queueing.

**`FeatureLocation`** = `{ chain, countryCode? }`. Built by `adapter/nominatim`; passed by `cli` to `planFeature`. A feature with no coordinates, or one for which `/reverse` reports no data, gets `{ chain: [] }`: an empty chain and no country code.

**Chain** (`BoundaryChainItem[]`, walked by `core/boundary-index`): items `{ id: string, defaultLanguage?: string }`, nearest boundary first and outermost last, administrative boundaries only. An empty array means "no hierarchy".
- `id` = the OSM type letter followed by the OSM ID, e.g. `R2618211` (the same `N`/`W`/`R` letters the `features` table uses). Never Nominatim's `place_id`, which Nominatim documents as differing between installations and changing on re-import. (Within one run it is still a safe key for step 2's `/details` cache, because that cache lives only as long as the run.) `id` is also the key of the `default_language` cache (step 6).
- `defaultLanguage` = the raw text of the boundary's `default_language` tag, exactly as found (e.g. `sr-Cyrl;en`); left out when the boundary has no such tag. Splitting, trimming, lower-casing and suffix stripping happen only where the value is used, in the one clean-up that Tier 1 and Section 3.4 step 2 share (Section 7, `core/language-resolver`); never in `adapter/nominatim` or `core/boundary-index`.

**`countryCode`** = the top-level `country_code` of step 2's `/details` reply (or, when step 1 got the synthetic country result, that result's `address.country_code`), trimmed and lower-cased (e.g. `pl`); left out when missing or blank. It is read for every feature that reaches step 2, whether or not step 5 runs and whether or not step 5 finds the country's boundary. It costs no extra request (it comes from the cached reply). `adapter/nominatim` does nothing else with it; only Tier 1's country fallback interprets it.

**Building the location**, for a feature with coordinates (a feature without them never gets here; Section 3). Every request URL is `--nominatim-url`, with any trailing `/` removed, plus the path.

1. `GET /reverse?lat=<lat>&lon=<lon>&zoom=15&layer=address&format=jsonv2`.
   - Never drop these two parameters. At the default zoom (18), `/reverse` answers with the street or POI nearest to the point, whose address can be across a border (on Nominatim 5.3.3, a point 47 m from a street in the next town got the next town). At `zoom=15` it returns the smallest address area containing the point, or a place node inside that area (accepted). Zoom 15 loses no level that is part of the address: it covers address ranks ≤ 25, and Nominatim's default address-level settings map every `admin_level` to rank ≤ 24 or to 0 (keep those defaults). Rank 0 means "not part of any address", so those levels are missing from step 2's list whatever the zoom (Section 3, the known limit on rank-0 levels). `layer=address` keeps out non-address features such as a surrounding park or lake. Since all features in one area then share a `place_id`, step 2's cache saves nearly every `/details` call.
   - **No data**: the reply has HTTP status 200 and its `error` field is exactly the string `Unable to geocode`. That is what the pinned version returns for an empty result (Nominatim 5.3.3, `format_json.py`; plan Task 11's contract test confirms status and text). Nominatim has no data at that location (open sea, a point outside the extract): return `{ chain: [] }` and stop for this feature.
   - Everything else that carries an `error` field, or comes with a status other than 200, is a real failure and stops the run. That covers an `error` object with `code` and `message` (how Nominatim reports a bad request or a server failure). It also covers a different text (`{"error":"Service unavailable"}` from a proxy). And it covers the exact no-data text arriving with another status (a `503`, or a `429` rate limit). A real error must never be mistaken for an empty hierarchy: that would let the run write names from Tiers 2–4 alone and move its checkpoint past features whose region was never read.
   - **The synthetic country result.** When Nominatim's data has nothing at the point (no address area, no nearby place node, no country row) but the point lies in its country grid, it answers (5.3.x, from its `country_name` table) with a result that has no `place_id`, `osm_type` or `osm_id`, `category` `place` and `type` `country`. This happens on regional extracts, exactly the deployment plan Task 10 uses, and it is a normal reply, not a malformed one. Recognize exactly this shape (a JSON object with no `error`, no `place_id`, no `osm_type`/`osm_id`, `category` `place`, `type` `country`); any other reply without `place_id` stays a real failure. For it: skip `/details` and steps 3–4 (the chain gets no boundary entries); take `countryCode` from the reply's `address.country_code` (trimmed and lower-cased; left out when missing or blank); then run steps 5 and 6 with that code. It must come with HTTP status 200, like every normal reply.
   - Otherwise take the reply's `place_id`.
2. `GET /details?place_id=<place_id>&addressdetails=1&format=json`, and read the reply's `address` list. (`/reverse`'s own `address` holds names only, with no OSM IDs; that is why this call is needed. Using `place_id` here is fine: it is used within one run, against one instance, and never stored.)
   - Every entry has `class`, `type`, `rank_address` and a boolean `isaddress` (step 3). Entries that stand for an OSM object also have `osm_type`, `osm_id` and `admin_level`: an administrative boundary has its real level, while other objects get a placeholder (a street comes with `admin_level` 15), which never matters because step 3 keeps administrative entries only. A house number, a postcode or the country has none of these three fields.
   - The reply also has a top-level `country_code` (used in step 5, and returned as `countryCode`).
   - Cache by `place_id` what steps 3–5 read (the `address` list and `country_code`), and make this call only when the `place_id` is not cached yet.
   - Steps 3–6 still run for every feature, cached or not, so the counts below still count features.
3. First drop every entry whose `isaddress` is not `true`, before any other filtering, ordering or counting. `/details` also lists competing candidates that Nominatim did not select for the address (`isaddress: false`); such an unselected boundary must never supply a `default_language`. Dropped entries are not counted. Then keep only entries with `class` = `boundary` and `type` = `administrative`.
   - Ignore any of those with no `osm_id` or no numeric `admin_level`: without an ID there is nothing to look up, and without a numeric level the entry cannot be ordered. Nominatim can leave the ID off an entry, so this is expected, not an error, but it is never silent: count every ignored entry under its `admin_level` ("unknown" when there is no numeric one), for `cli` and the summary (Section 5).
   - Exception, for counting only and only for entries without `osm_id`: an entry with `admin_level` 2 and no `osm_id` is the country (some versions list it that way). Step 5 reads it separately and counts for itself, so drop it here without counting.
   - An entry with `admin_level` 2 that does have an `osm_id` is not ignored: it stays in the chain like any other boundary, and step 5 is skipped.
   - Sort what is left by `admin_level`, largest number first, comparing as numbers (some versions return text). Use a stable sort, so entries with the same level keep Nominatim's order. This makes "nearest first" independent of Nominatim's own ordering.
4. Make one chain item per remaining entry: `id` = the type letter (`N`, `W` or `R`) followed by `osm_id`, e.g. `R2618211`. If the type comes spelled out (`relation`), convert it to the letter.
5. **The country.** The address list does not give the country as an entry with an ID (on Nominatim 5.3.0 it is `class` `place`, `type` `country`, with no `osm_id` or `admin_level`; other versions may give an administrative `admin_level` 2 entry with no ID; step 3 drops both). Yet country relations often carry `default_language` (October 2026: 173 of the 239 country boundaries in OSM, e.g. Canada `en`, Germany `de`), so the country gets its own step:
   - Skip this step if step 3 kept an entry with `admin_level` 2: it has an ID and is already in the chain.
   - Otherwise read `country_code` (e.g. `ca`; from `/details`, or from step 1's synthetic country result). If it is missing or blank, there is no country item: count the feature under "country" and go on.
   - Look the code up in the country cache. If it is not there, call `findCountryBoundary(country_code)` (`adapter/postgres`, Section 7, handed in when the adapter is created) and cache its outcome under the code, found or not. If the call rejects, that is a real failure and stops the run.
   - The outcome depends only on the country code and the imported `features` table. Every feature of a country therefore gets the same country item, in any processing order and after any restart. That is why the country is not asked from Nominatim: `/details` gives it no ID, and `/reverse` at the country zoom answers for the feature's own coordinates, so two features of the same country can get different answers (near a border, the neighbouring country). With one cached answer per code, whether a feature got the country's `default_language` would then depend on which feature filled the cache first, and a restart between two features could change the second one's output even with `--prefixed`.
   - If there is a boundary, add `{ id, defaultLanguage }` as the last chain item (the country is the outermost region; `defaultLanguage` left out when the relation has none). Store its `default_language` in step 6's cache under that `id`, so that step 6 never asks `/lookup` about it. If there is none (the extract has no such relation, or it lacks the `ISO3166-1` tags), add nothing and count the feature under "country". This is done for every feature that ends up without a country item, including when the outcome came from the cache, so that the loss of country-level values is never silent. A regional extract usually still has the country's relation, with all its tags, even when its members are cut off: such a row is kept with a NULL `geom` (Section 6), and the lookup ignores `geom`.
6. For every chain `id` not yet in the `default_language` cache, look up its `default_language`. Make one `GET /lookup?osm_ids=<id>,<id>,…&extratags=1&format=jsonv2` call for all of this feature's uncached IDs (Nominatim accepts at most 50 IDs per call; split the call if there are more).
   - Always pass `format` explicitly: some Nominatim versions answer `/lookup` in XML by default.
   - Match each result to its `id` by the result's own `osm_type` and `osm_id`, not by its position. In `/lookup` results the type is usually spelled out (`relation`, `way`, `node`), so convert it to its letter first.
   - Read `extratags.default_language` and cache it under that `id`. A boundary with no `default_language`, or with no result at all, is cached as "has none", so it is never looked up again. A `default_language` that is present but blank is cached and passed on exactly as found; `core/boundary-index` is what skips it.
   - Then fill each chain item's `defaultLanguage` from the cache.

`adapter/nominatim` never splits, trims or interprets `default_language`; it only passes the raw text on.

**Entries without an ID.** Ignoring (and counting) them is the normal handling at every level, at run time too. The real problem would be administrative entries *below* the country level (`admin_level` above 2) generally lacking IDs: then this design cannot read `default_language` on that Nominatim version. The plan's contract test (Task 11) checks this before anything is built on it; its fallback is a different design. The country is the exception, handled by step 5. If `features` has no relation that step 5 can find for the country, a `default_language` on the country relation cannot be read; features whose region language is set only there fall back to the country table, or else to Tiers 2–4, and the "country" count shows how many.

**A normal reply** has HTTP status 200, and is:
- for `/reverse`: a JSON object with a `place_id`, or exactly step 1's "no data" reply, or exactly step 1's synthetic country result;
- for `/details`: a JSON object with an `address` list whose entries each carry a boolean `isaddress`. An empty list is normal: it gives no boundary entries, and step 5 still looks for the country;
- for `/lookup`: a JSON array.

Anything else is a real failure and stops the run. The error message names the request and what was wrong (for an `error` object, including its `code` and `message`); `cli` then puts the feature's type letter and ID in front of it. Real failures include:
- a timeout;
- any reply with an HTTP status other than 200, whatever its body (with or without an `error` field, even the exact "no data" text);
- a reply that isn't valid JSON;
- a JSON reply of the wrong shape (e.g. a `/details` reply with no `address` list, which means Nominatim's output format has changed);
- an `error` field in a `/details` or `/lookup` reply;
- in a `/reverse` reply, an `error` field that is anything other than the exact string `Unable to geocode` (an object, or another text).

Only `/reverse`'s exact "no data" reply (step 1) means "no data".

**Timeout**: every request `adapter/nominatim` makes (`/reverse`, `/details` and each `/lookup`) has the same fixed timeout of 60 seconds, not configurable. A timeout stops the whole run, so the value is deliberately generous: far longer than a healthy request takes, yet short enough that a hung server can't stall the run forever.

**`planFeature(feature: Feature, location: FeatureLocation, options: PipelineOptions): PipelineResult`** (exported from `src/index.ts`, Section 6):
- `options` = `{ prefixed, targetLangs }`; `targetLangs` is already normalized (Section 5), or absent, meaning all 52.
- `fills`: one item for every `(feature, target language)` to be filled by transliteration. `key` is the final tag key, already reflecting `--prefixed` and Serbian's special keys (Section 3.4 step 4).
- `directWrites`: the direct-write entries of Section 3.3.
- `noPrimarySource`: `true` for a whole-feature skip, `false` otherwise. When it is `true`, `fills` and `directWrites` are both empty: there is nothing to fill from, and Section 3.4 finds no Serbian value for such a feature (Section 3.3). Counting whole-feature skips is the caller's job.
- **This result is before the script check.** A fill whose `text` fails `validateLanguage(fromLanguage, text)` (Section 3.3) is still in `fills`. Dropping and counting it is the engine's job, when the fill is handed to it. The engine does not check `directWrites` at all, and `noPrimarySource` has nothing to do with validation skips.

```ts
type OsmType = 'N' | 'W' | 'R';
type Feature = { osmType: OsmType; osmId: number; tags: Record<string, string> };
type BoundaryChainItem = { id: string; defaultLanguage?: string };
type FeatureLocation = { chain: BoundaryChainItem[]; countryCode?: string };
type PipelineOptions = { prefixed: boolean; targetLangs?: string[] };
type Fill = { osmType: OsmType; osmId: number; fromLanguage: string; toLanguage: string; text: string; key: string };
type DirectWrite = { osmType: OsmType; osmId: number; key: string; value: string; guarded: boolean; countsFor: string | null };
type PipelineResult = { fills: Fill[]; directWrites: DirectWrite[]; noPrimarySource: boolean };
```

`osmId` is a JavaScript `number` everywhere in the tool (OSM IDs are far below 2^53). `pg` returns `bigint` columns as strings, so `adapter/postgres` converts them when it reads, for features and the checkpoint alike (plan Tasks 12 and 13). The read query also returns each feature's `lat` and `lon`, each `number | null`. (`OsmType` above is only shorthand for the literal union; the exported type names are the seven listed in Section 6.)

**The engine's three injected functions.** `core/transliteration-engine` receives them from `cli` when it is created; unit tests pass fakes.
- `transliterate(texts, { from, to, spelling })`: the library's signature and result order (one result per input text).
  - The engine always passes `from` and `spelling: 'established'`. Whatever stands in for the library (the worker pool, a test fake) must pass all three options on unchanged.
  - A call that throws, or returns a different number of results than texts, does not stop the run: the engine retries the batch one text at a time, and skips and reports each text whose own call fails (Section 3.3). So the function must also work for a single text.
  - The one exception is `TransliteratorUnavailableError`, exported by `core/transliteration-engine`. A rejection with it says that the function itself can no longer work, not that a text failed. The engine never retries it or skips for it: the flush rejects with it, which stops the run. The library's own `transliterate` never throws it; the pool rejects with it when a worker fails (Section 7).
  - A blank result is not an error: the engine drops that entry and counts it as a skip.
  - `cli` passes the library's `transliterate` directly at `--concurrency` 1, and a function backed by `adapter/transliteration-pool` above 1.
  - The engine may start several `transliterate` calls at once during a flush; how many really run in parallel is the pool's business. The single-text calls that retry one batch are made one at a time.
- `write(batch)`: takes one tag key per call, `batch = { key, guarded, entries: [{ osmType, osmId, value }, …] }`, with each feature at most once.
  - It returns (as a promise) the number of rows the statement actually changed. If the database rejects the statement, the promise rejects with an error that starts with the tag key and the number of entries (Section 7).
  - `cli` passes `adapter/postgres`'s write function.
  - The engine sends one batch at a time and waits for each to finish before sending the next (Section 3.3). It credits each returned number to the language the batch belongs to: a bucket's `toLanguage`, or a direct-write group's `countsFor` (none for `name:sr-Cyrl`).
- `warn(message)`: prints `message` as one line on stderr. The engine calls it only for the transliteration-error reports of Section 3.3. It returns nothing, and the engine doesn't wait for it. `cli` passes a function that writes to stderr.

**What the engine offers `cli`**:
- take one feature's pipeline result (asynchronous, because a threshold flush can happen inside it);
- flush everything (every bucket and the direct-write queue), finishing only when every write has completed;
- report the per-language totals and the skip counts (failed validation; empty transliteration result; transliteration error, in total and per language pair).
