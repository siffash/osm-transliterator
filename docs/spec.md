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
- **Fill**: a value written through `transliterate()`. Its source text is queued in a `(fromLanguage, toLanguage)` bucket and transliterated when the bucket flushes.
- **Direct write**: a value written without `transliterate()` (Serbian values, copy-backs, as-is copies). It is queued on the direct-write queue (Section 3.3).
- **Guarded write**: skips any row that already has the key. **Unguarded**: overwrites. Only the plain `name:sr` write of Section 3.4 step 3 is unguarded.

## 1. Overview

A CLI and a library (TypeScript, Node.js) that fills in missing `name:<lang>` tags on OpenStreetMap features, for every supported language, by transliterating from a name the feature already has.

- **Reads and writes** one PostgreSQL database imported with `osm2pgsql` (table `features`, Section 6). This is the user's local copy; the tool never modifies osm.org.
- **Reads only** a separately self-hosted Nominatim (imported with the `extratags` style, Section 6), and only to resolve administrative-boundary hierarchies. It never writes to Nominatim's tables.

**Transliteration library**: [`transliterate-any-to-any`](https://github.com/siffash/transliterate-any-to-any) (52 languages), latest version. The API used:

- `transliterate(text: string | string[], { from?: string, to: string, spelling?: 'orthographic' | 'established' }): Promise<string | string[]>`. Codes are BCP-47. An array input returns an array of the same length and order. The tool ALWAYS passes `from` and `spelling: 'established'`; it never relies on the library guessing the source (Section 3.2 Tier 3 says why). The function throws when `from === to`, and when the text fails `validateLanguage(from, text)`.
  - What `established` does (Sections 3.3–3.5 rely on it): most Latin-script targets keep a Latin-script name unchanged, and use the established romanization for some scripts. Exactly five Latin-script targets, `az`, `lt`, `lv`, `sq` and `sr`, still re-spell a Latin-script name by its pronunciation in the source language, so for them the source language must really be known. The option has no effect on non-Latin-script targets.
- `validateLanguage(langCode: string, text: string): boolean`: whether `text`'s script fits `langCode`. Never throws when `langCode` is one of the 52. Any other code may throw; the tool never passes one.
- `detectLanguage(text: string): string | undefined`: guesses the language from the letters alone. Where several languages share the letters, it picks the most common one (e.g. `en` over every other Latin-script language), so for Latin-script text it is a weak guess. Returns `undefined` for no letters, or for letters no supported language uses. **Throws** when the text mixes letters of different languages. Used only by Tier 3.
- `languages`: an object keyed by language code. `languages[code].script` is the script (`'Latn'` for Latin). Two languages share a script if and only if their `script` values are equal. Used by Sections 3.3 and 3.5. Its keys are the reference set for the Tier 4 list test (plan Task 5).
- `spellingAffects({ from, to })`: used only by the `RESPELLING_LATIN_TARGETS` test (Section 3.3).

## 2. OpenStreetMap Tag Conventions Used

| Tag | Meaning |
|---|---|
| `name` | The default name, conventionally in the locally dominant language. |
| `name:<lang>` | The name in language `<lang>` (BCP-47; may carry a script or region subtag, e.g. `name:sr-Cyrl`, `name:fr-CA`; see Section 3.1). Read as an existing name. Written by default. |
| `name:<lang>:x-translit` | Written instead of `name:<lang>` under `--prefixed`, so generated values stay apart from human ones. A marker. |
| `default_language` | Set on administrative-boundary relations: the language `name` is conventionally written in inside the region. Set on the largest region where it holds and overridden on sub-regions where it differs. It may be a `;`-separated list for a multilingual region, which does not say which language any one `name` is in (Section 3.2, "single-language region"). |
| `not:name[:lang]`, `old_name[:lang]` | Out of scope: never read, never written. |

## 3. Algorithm

Applies to every in-scope feature (Section 4). Features are processed one at a time, in one fixed order: by `osm_type`, then `osm_id`. The type is a single letter, so the order is `N` < `R` < `W`.

**Normalized on reading.** Every `name` and `name:<tag>` value (`:x-translit` keys included) is passed through `normalizeText` (NFC + trim, Section 6) as it is read, before anything else looks at it: the blank test, `validateLanguage`, the script tests of Section 3.4, `detectLanguage` and comparisons. Do this even though the library's own checks don't need it: the tool's script tests and comparisons need one form, and it writes the values it checked. A Serbian conversion (`toLatin`'s output) is not read from a tag, so `findSerbianVariant` normalizes it before checking it (Section 3.4).

**Blank values (reading rule).** A blank `name` or `name:<tag>` counts as absent: it is never a candidate, never a source, and never makes a language present. A blank `default_language` counts as not set, so Tier 1's walk carries on to the next boundary up. This rule is about reading only:
- A guarded write only checks whether the key exists, so for a language whose tag is blank, the tool computes a fill that then changes no row. Accepted; do not special-case it.
- The one unguarded write, plain `name:sr` (Section 3.4 step 3), does replace a blank `name:sr`.

**Region.** The boundary that supplies the `default_language` Tier 1 uses:
- the feature itself, when it is `boundary=administrative` and has a non-blank `default_language`;
- otherwise the nearest boundary in the feature's ancestor chain that has a non-blank `default_language`. `adapter/nominatim` builds and caches the chain (Section 7.1; its country item comes from `features`, step 5); `core/boundary-index` walks it.

Known limit, accepted (do not try to prevent it): the chain comes from a single point, so for a large feature it can contain boundaries smaller than the feature, and Tier 1 may use one of their `default_language` values.

Known limit, accepted (do not try to prevent it): the chain holds only the boundaries Nominatim selected for the address (Section 7.1 steps 2–3). Nominatim's default address-level settings give some administrative levels address rank 0, which leaves them out of every address hierarchy, so a `default_language` on such a boundary applies only to the boundary itself (its own tag, above). The PostGIS design of plan Task 11's fallback would fix this; it is deliberately not used.

**Checkpointing.**
- Every `--batch-size` features, the tool does a *full flush*: every bucket (full or not) and the direct-write queue, including worker-thread transliterations still in flight and the writes of their results. It waits until every one of those writes has completed. Only then does it save the position (OSM type and ID of the last finished feature) to the one-row table `osm_transliterator_checkpoint`.
- The row also stores the flags that affect scope or output: `--include-poi`, `--target-langs` (normalized as in Section 5) and `--prefixed`. It does not store `--batch-size` or `--concurrency`: they don't change what gets written, so they may differ on resume.
- Every run starts by reading the row:
  - no row → start from the beginning;
  - a row whose flags match exactly → resume right after the saved position;
  - a row whose flags differ → stop immediately, with an error telling the user to either rerun with the original flags or delete the `osm_transliterator_checkpoint` row.
  No flag controls any of this.
- Until the first checkpoint is saved there is no row, although values may already be written (the direct-write queue flushes whenever it fills). A run stopped then leaves no row, so the next run starts from the beginning with whatever flags it is given. This is intended, and the same as deleting the row, which is always allowed: the flag check protects only resuming.
- When the feature list is exhausted, do one last full flush. Delete the row only after a clean, uninterrupted finish, that last flush included.
- `adapter/postgres` owns the table's SQL (create, read, write, delete); `cli` decides when to call it.
- **Exclusive write access (the operator's job, not enforced).** For the whole run the tool must be the only writer to `features` and the only run against the database. Nothing checks this. The flush and checkpoint rules above, and Section 3.4 step 3's unguarded `name:sr` overwrite, are correct only under this assumption.
- The checkpoint cannot tell that `features` was re-imported after it was saved, so the row (or the whole table; the tool recreates it) must be deleted before re-importing. There is no detection.
- **Frozen inputs (the operator's job, not enforced).** A run and every resume of it must see the same inputs:
  - the same Nominatim data: no re-import, and no replication updates until the run has finished;
  - the same build of the tool and of its libraries (`transliterate-any-to-any` included).

  Nothing detects a change: the checkpoint stores only the flags. Guarded writes never replace what an earlier run wrote, so to regenerate under changed inputs, start again from a fresh import of `features` (deleting the row, as above).

**Failures.** These stop the whole run, with no retry and no skipping:
- a Nominatim error or timeout (Section 7.1);
- a failed database write;
- a failed worker pool: a worker that crashes, exits or cannot be started (Section 7, `adapter/transliteration-pool`);
- any other error, such as a lost connection, or an error thrown by `planFeature`.

Restarting is cheap, thanks to the checkpoint; skipping would move the checkpoint past features that were never properly handled. A failure that one record causes comes back at the same feature on every restart, so the error must make it easy to find:

**What the error says.**
- An error from the Nominatim call or from `planFeature`, while one feature is being handled: `cli` puts that feature's type letter and ID in front of the message (e.g. `W123456: …`).
- A failed database write: the error names the tag key and the number of entries in the batch (`adapter/postgres`, Section 7).
- A failed worker pool: the error says that a worker failed, not a text, and carries what Node reported: the worker's error (e.g. a worker file that could not be found) or its exit code (`adapter/transliteration-pool`, Section 7).
- Any other error (a lost connection, say): its own message, unchanged.

In every case the checkpoint stays as the last successful flush left it.

**A failing `transliterate()` call never stops the run**, unless the worker pool behind it has failed (above). When a call throws, or returns the wrong number of results, the flush retries its batch one text at a time, writes the result of every text that works on its own, and skips each text whose own call fails (Section 3.3, "Flushing a bucket"). Each such skip is counted per language pair in the summary (Section 5) and reported on stderr as it happens (up to a limit per pair, Section 3.3). Why this differs from the failures above: the tool rules out the library's documented failures before every call (the text passes `validateLanguage(from, text)`, Section 3.3 step 4, and `from` is never `to`), so what is left is a library bug on a text or a whole pair. Stopping for it would stop every restart at the same place, while a skip costs one name in one language, which a later run with a fixed library fills in.

Known limit, accepted (do not add a threshold that stops the run): a language pair that fails for every text is skipped for every feature. It shows on stderr from its first flush; stopping the run is the operator's call.

**Killing the process** at any moment is as safe for the data as a failure. The checkpoint is saved only after the writes it covers are complete, and the write order of Section 3.3 protects the one overwrite. No signal handling is needed.

**Re-processing in default mode (accepted; do not fix).** Without `--prefixed`, a name the tool wrote looks human-made when the feature is processed again (after an interrupted run, or on any later run). It can then become a source for a language that is still missing, and change which tier finds the source: with `established`, many Latin-script fills equal `name`, so Tier 2 may find one matching tag where it found none, or several where it found one. A feature whose source Tier 3 guessed may then get a known source, and the languages the guess left without a value (Section 3.3, "Detected source language") are filled from it: `az`, `lt`, `lv`, `sq` and `sr` for a Latin-script `name`, the detected language itself for a non-Latin-script one.

With `--prefixed` none of this happens: markers are never sources.

**No location data.**
- A `/reverse` reply that reports no data (Section 7.1 step 1) is not a failure: the feature has no region from the chain and no country code, and the cascade goes on.
- A feature with no computable point (Section 7) is never sent to Nominatim. It is processed the same way, with `{ chain: [] }`.
- A `boundary=administrative` feature with its own `default_language` is still resolved through Tier 1's own-tag check and Section 3.4 step 2's own-tag check, and neither needs coordinates.

### 3.1 Resolving language variants (script and region subtags)

In `name:<lang>`, `<lang>` may carry a script or region subtag after a `-` or `_` (`sr-Cyrl`, `fr-CA`). The tool never interprets the suffix: language tags are grouped by base code, and the text itself decides between variants. The base code is compared case-insensitively when reading; the tool writes its own keys exactly as spelled in this spec, with lowercase codes.

`resolveLanguageVariant(feature, baseLangCode)`:

1. Collect every tag whose key is either `name:<base>`, or `name:<base>` followed by `-` or `_` and then a remainder that contains no `:`, with `<base>` matched case-insensitively. Skip blank values. A key with any `:` after the language part is never collected, so no `:x-translit` key (notably `name:sr-Latn:x-translit`) is mistaken for a human variant.
2. Keep the candidates that pass `validateLanguage(base, value)`. This is what settles `sr-Cyrl` vs `sr-Latn`: the library's `sr` is Latin-script Serbian, so Cyrillic values fail.
3. None left → return nothing.
4. One left → return its value.
5. Several left → **tie-break**, one function shared with `findSerbianVariant`. Apply the steps in order and stop as soon as one candidate remains:
   1. If some candidates have a key with no suffix, keep only those.
   2. If some remaining values equal the feature's `name` under `normalizeForComparison`, keep only those. (A feature with no `name` matches nothing, so all stay.)
   3. If some remaining keys spell the base code in lowercase, keep only those.
   4. Sort the remaining full keys in plain character-code order (not locale-aware) and take the first.

**Serbian source lookups.** `resolveLanguageVariant` never calls `findSerbianVariant` (Section 3.4) itself. Exactly four places call it. Lookups 1, 3 and 4 call it only after `resolveLanguageVariant(feature, 'sr')` has returned nothing; lookup 2 calls it in any case:

1. Tier 1, for `sr`. When `L` is `sr`: `findSerbianVariant(feature, name)` for attempt (b) (a single-language region; a multilingual region when `name` is `isCyrillicScript`; or a country `L` with no region language found); where (b) is not made (a multilingual region with any other `name`, or a country `L` under a region whose languages are all unsupported), `findSerbianVariant(feature)` without the extra candidate, as part of attempt (a). When `sr` comes later in the region's list: `findSerbianVariant(feature, name)` for attempt (c), which is made only for an `isCyrillicScript` `name`.
2. Tier 2: `findSerbianVariant(feature)`, called whether or not `resolveLanguageVariant(feature, 'sr')` returned a value. Serbian has a spelling in each script, and `name` may be written in either:
   - `sr` matches when `normalizeForComparison(name)` equals `normalizeForComparison` of either spelling: the Latin one, `resolveLanguageVariant(feature, 'sr')`, or the Cyrillic one, `findSerbianVariant(feature)`'s `.cyrillic`. A spelling that is absent matches nothing. `sr` is one code in Tier 2's count, whichever spelling matched. No converted value is compared: a Latin `name` does not match a Cyrillic-only tag through its conversion.
   - The source text is the Latin text that Tier 1 (a) and Tier 4 use for `sr`: `resolveLanguageVariant(feature, 'sr')` when it returns a value, otherwise `findSerbianVariant`'s `.latin`.
   - Why both spellings: a Cyrillic `name` with a matching `name:sr-Cyrl` must still match `sr` once a correct `name:sr-Latn` is added.
3. Tier 4, when it reaches `sr`: `findSerbianVariant(feature)`. The source text is `.latin`.
4. Section 3.4 step 2, which decides what `name:sr` holds, independently of the three above.

### 3.2 Stage 1 — Determine the source language and text together

Try the tiers in order; the first one that yields a `(language, text)` pair wins. If none does, the feature is a whole-feature skip.

A feature may have no `name` at all (any `name:` key puts it in scope, Section 4). That is not an error:
- Tier 1's bare-`name` attempt has nothing to validate. For `L` = `sr`, `findSerbianVariant` still runs (from attempt (b), or from (a) where (b) is not made), with no extra candidate, and can still find a Cyrillic `name:sr*` tag. Attempt (c) is not made: it needs a Cyrillic `name`.
- Tiers 2 and 3 find nothing.

**The tier order is deliberate: the language of `name` is never guessed from a list.** Tier 1 takes it from the region's tag, or from the country; Tier 2 from a single tag holding the same text; Tier 3 from the letters of `name`. Tier 4 uses a list only to choose among languages the feature is tagged with.

**Tier 1 — region default.**
- The raw value is the feature's own `default_language` when the feature is `boundary=administrative` and the tag is non-blank. Otherwise it is `core/boundary-index`'s result: the first non-blank `defaultLanguage` in the chain.
- Turn it into `L`: split on `;` (no `;` means a list of one item); trim and lower-case each item; strip any suffix (keep only the part before the first `-` or `_`); `L` = the first item that is one of the 52.
- **Single-language region**: after that same clean-up (with blank items dropped), the list holds exactly one distinct code, supported or not (e.g. `sr-Cyrl;sr-Latn`). Two or more distinct codes make it **multilingual**, even when only one of them is among the 52. Section 3.4 step 2 uses the same test.
- **Tier 1 tries only `L`**, never the later items, with one exception: `sr`, for an all-Cyrillic `name` (attempt (c), below). If Tier 1 yields nothing, go to Tier 2, and do NOT try the country fallback: a region that gives an `L` is never overridden by the country.
- The attempts, (a) and (b) with `L`, (c) with `sr`:
  - (a) `resolveLanguageVariant(feature, L)`. For `L` = `sr` wherever (b) is not made, failing that, `findSerbianVariant(feature)` (tags only, no extra candidate) and its `.latin`;
  - (b) failing (a), the bare `name`, if `validateLanguage(L, name)`. For `L` = `sr`, instead call `findSerbianVariant(feature, name)` and use its `.latin`. Attempt (b) is made only:
    - in a single-language region;
    - in a multilingual region, only when `L` is `sr` and `name` is `isCyrillicScript` (Section 3.4, "Script tests"; the exception below);
    - with a country `L`, only when no region language was found at all (below).
  - (c) failing (a), only when `sr` is a later item of the region's list (not `L`) and `name` is `isCyrillicScript` (the exception below): the attempts that `L` = `sr` would make here, with `sr` as the language. First `resolveLanguageVariant(feature, 'sr')`; failing that, `findSerbianVariant(feature, name)` and its `.latin`. Such a region is multilingual and its `L` is not `sr`, so (b) is never made there. Attempt (c) never runs with a country `L`: a region that lists `sr` always gives an `L`.
  Any success is the source. Its language is `L` for (a) and (b), and `sr` for (c).
- Why (b) needs a single-language region: a list does not say which of its languages a bare `name` is in (above). In a multilingual region the bare `name` goes on to Tiers 2–4; explicitly tagged variants (attempt (a)) still count.
- The one exception, `sr` in the region's list with an all-Cyrillic `name`, wherever `sr` stands in the list (attempt (b) when `L` is `sr`, attempt (c) otherwise): here the evidence is the script, not the position in the list, and `findSerbianVariant` takes the `name` only if its conversion is valid Serbian Latin (Section 3.4). Section 3.4 step 2 writes `name:sr` from that `name` on the same evidence.
  - Where `sr` comes later in the list, it is tried only after `L`'s attempt (a), so an explicit `name:L` tag is still the source.
  - A Latin or mixed-script `name` never qualifies; it goes on to Tiers 2–4.
  - Known limit, accepted, the same as Section 3.4 step 2's: when another Cyrillic-script language, supported or not, is also listed, a `name` in that language whose conversion happens to be valid Serbian Latin is taken as Serbian.
- The region gives no `L` when no non-blank `default_language` is found at all (an empty chain included, Section 3), or when none of its items is one of the 52. Then use the country fallback.

**Tier 1's country fallback.** Used only when the region gives no `L`.
- `L` = what `core/country-languages` returns for the feature's `countryCode` (the ISO 3166-1 alpha-2 code from Nominatim, Section 7.1). No code, or a code the table has no entry for → Tier 1 finds nothing.
- With a country `L`, Tier 1 makes the same attempts (a) and (b) (attempt (c) needs `sr` in the region's list), with two differences:
  - Never a copy-back (`sourceKind` is never `'regionBareName'` here): the country is a weaker sign than the region, so it may pick the source language, but nothing written may claim that `name` is in it. When attempt (b) produced the source, `sourceKind` is `'countryBareName'`, and only a Latin-script `L` outside `RESPELLING_LATIN_TARGETS` gets `name` as-is (Section 3.3, "Country source language").
  - Attempt (b), the bare `name`, is made only when no non-blank `default_language` was found at all. When the region has one but none of its items is among the 52, it says `name` is in an unsupported language, so only attempt (a) is made, and the bare `name` goes on to Tiers 2–4.
- A `default_language` on the country relation itself is part of the chain (Section 7.1 step 5) and counts as the region, so the table matters only when the country relation has none, or `features` holds no relation for the country.

**The country table** (`core/country-languages`) maps a lower-case ISO 3166-1 alpha-2 code to one of the 52.
- A country has an entry if and only if CLDR's territory data (`supplementalData.xml`, `territoryInfo`) lists exactly one language with `officialStatus` `official` or `de_facto_official` for it, and that language is one of the 52.
- Languages are compared by base code (the part of CLDR's code before any `_`), and each is counted once (`sr` + `sr_Latn` is one language, `sr`).
- `official_regional` does not stop a country from having an entry.
- The table is data in the code, built as described in the plan (Task 5). It is never read from CLDR at run time.
- Known limit, accepted: where a regional language is written in `name` and no boundary carries `default_language` at all, that `name` can pass the country language's script check. Its fills then use the wrong `from` language (no copy-back claims it), and the as-is copy into a Latin-script country `L` may not be the name actually used in `L`.

**Copy-back write.** It is produced when all of these hold:
- `sourceKind` is `'regionBareName'`: the source came from attempt (b) with an `L` from the region (never from the country), or from attempt (c)'s `findSerbianVariant` call (Output, below);
- the source's language is not `sr` (Section 3.4 has its own mechanism for `sr`). Test the source's own language, not the region's `L`: attempt (c)'s language is `sr`, while its `L` is another language. This leaves attempt (b) in a single-language region, where the source's language is `L`;
- `L` is in `--target-langs`, when that flag is given;
- the feature has no marker `name:L:x-translit`, whether or not `--prefixed` is given (checked explicitly: `resolveLanguageVariant` never sees markers, Section 3.1).

It is a guarded direct write:
- key: `name:L`, or `name:L:x-translit` under `--prefixed`;
- value: the source text, i.e. the bare `name` after `normalizeText`;
- `countsFor`: `L`.

**Tier 2 — name-tag match.**
- Take every base code among the feature's language tags that is one of the 52. For each, compare `normalizeForComparison(name)` with `normalizeForComparison` of `resolveLanguageVariant(feature, code)` (for `sr`, with both its Latin and its Cyrillic spelling: Section 3.1, Serbian lookup 2).
- Exactly one code matches → it is the source: `language` = that code, `text` = its resolved value (for `sr`, its Latin text, Section 3.1, Serbian lookup 2).
- Several match → Tier 2 finds nothing: several equal tags are most likely copies of `name`, so picking one would be a guess.
- None matches → Tier 2 finds nothing.

**Tier 3 — the letters of `name`.** Only for a feature that has a `name`.
- Call `detectLanguage(normalizeText(name))`.
- If it returns one of the 52, that is the source: `{ language: <detected>, text: <name>, sourceKind: 'detected' }`.
- `undefined`, or a throw (mixed scripts) → Tier 3 finds nothing. Catch the error: it never stops the run.
- A detected language is only a guess, and the rest of the tool treats it as one (Section 3.3, "Detected source language").

**Tier 4 — ordered fallback.** Go through this list (shallowest orthographic depth first, deepest last) and use the first code for which `resolveLanguageVariant(feature, code)` returns a value (for `sr`, see Section 3.1, Serbian lookup 3):

```
fi, ka, tr, az, sr, hr, bs, mk, id, ms, sq, hy, es, it, cs, sk, lv, lt, et, ro, bg, kk, tg, hu, pl, sl, vi, ko, hi, mt, ca, pt, de, nl, uk, ru, el, sv, no, lb, is, bn, da, fr, en, th, ur, fa, ar, he, zh, ja
```

- This list must hold exactly the library's languages, each once (plan Task 5 tests it).
- It is the tool's only list of supported languages (Terms): a language the library supports but the list leaves out is never a source and never filled.
- When the library gains a language, insert it by orthographic depth.

**Output** (handed to Sections 3.3–3.5): `{ language, text, sourceKind }`, or nothing at all (a whole-feature skip; the caller counts it, Section 7.1; the resolver keeps no counter). `sourceKind` says which attempt produced the source, and is exactly one of:
- `'regionBareName'`: Tier 1's attempt (b), with an `L` from the region (a single-language region, or the all-Cyrillic `sr` exception), and the `findSerbianVariant(feature, name)` call of attempt (c) (the same exception). Only the copy-back reads it.
- `'countryBareName'`: Tier 1's attempt (b), with an `L` from the country fallback. Only Section 3.3's "Country source language" reads it.
- `'detected'`: Tier 3. Read by Section 3.3 and Section 3.4 step 4.
- `'tag'`: every other success, a tagged variant found by Tier 1's attempt (a), by attempt (c)'s `resolveLanguageVariant(feature, 'sr')`, by Tier 2 or by Tier 4.

For `sr`, attempt (b) gives `'regionBareName'` or `'countryBareName'`, and attempt (c)'s `findSerbianVariant` call gives `'regionBareName'`, even when `findSerbianVariant` ended up using a `name:sr*` tag. No reader tells these apart from `'tag'` for `sr`.

### 3.3 Stage 2 — Fill missing languages

If there is no primary source, the feature gets no write at all: no fills, and no Serbian value (whenever Section 3.4 step 2 finds one, Section 3.2 has a primary source).

**Targets of this loop**: the 51 languages of the 52 other than `sr`, minus the source language (excluded up front; this is not a skip), and limited to `--target-langs` when given. `--target-langs` never limits sources, Section 3.5's map included. `sr` is decided by Section 3.4, whose step 4 may feed an ordinary `(from, 'sr')` fill into the buckets below. The copy-back (Section 3.2) and the as-is copies (below) are separate one-time writes, not part of this loop.

For each target `T`:
1. Skip `T` if it is present: `resolveLanguageVariant(feature, T)` returns a value, or the feature has the marker `name:T:x-translit`.
2. Its source is Section 3.5's map lookup for `T`. This is not always the primary source.
3. If the primary source is detected, Latin-script, and `T` is in `RESPELLING_LATIN_TARGETS` → `T` gets nothing, neither a fill nor a copy ("Detected source language", below). Nothing is counted for it, as for the excluded source language.
4. Skip `T` if the source text fails `validateLanguage(sourceLanguage, text)`, checked against the source language, not `T`. This counts as a validation skip. It is a safety net: every source except Tier 3's is already validated. `core/transliteration-engine` performs this check when the fill is handed to it, so the fills `planFeature` returns are *before* this check (Section 7.1).
5. Otherwise queue the fill.

**Detected source language** (`sourceKind: 'detected'`).
- The detected language `D` is excluded from the fill targets, like any source language. Whether `name:D` gets a value depends on whether that value would depend on the guess:
  - **Latin-script `D` outside `RESPELLING_LATIN_TARGETS`**: it would not, so `D` gets the source text **as-is**, as a guarded direct write (no `transliterate()` call, key `name:D` or, under `--prefixed`, `name:D:x-translit`, `countsFor` `D`), unless `--target-langs` leaves `D` out or `D` is present (step 1's test). Under `established`, a Latin-script target outside the five keeps a Latin-script name unchanged from any Latin-script source (plan Task 8 checks every pair), so this is what `D` would get whichever Latin-script language `name` is really in. It is not a copy-back.
  - **`D` in `RESPELLING_LATIN_TARGETS`**: `D` gets nothing: `D` re-spells a Latin-script name from any other language, so `name:D = name` would be the copy-back of a guess. Accepted: a right guess gets nothing either. A detected `sr` is left to Section 3.4 step 4, with the same result.
  - **Non-Latin-script `D`**: `D` gets nothing: a same-script fill re-spells the name, so `name:D = name` would be the copy-back of a guess. A script that only one of the 52 uses is no exception: the name may be in a language the tool doesn't support.
- **Latin-script source** (`languages[language].script === 'Latn'`): every other target is an ordinary fill, from the detected language (or, for a non-Latin target, from Section 3.5's map), and `spelling: 'established'` decides what it gets. The exception is `RESPELLING_LATIN_TARGETS` = `az`, `lt`, `lv`, `sq`, `sr`: each of them gets **nothing**, neither a fill nor a direct write. A fill would re-spell `name` from a guessed language, and a copy would claim that `name` is in `T`. (`sr` is not in this loop; Section 3.4 step 4 applies the same rule to it.) With a known source language (Tiers 1, 2 and 4), these five are filled normally. Non-Latin-script targets with no map entry for their script are still filled from the guess (accepted): left empty, they would have no name in their own script at all.
- **Non-Latin-script source**: every target other than `D` is an ordinary fill, including the targets that share the source's script.
- The as-is copy is not a fill. It never reaches a bucket, and step 4's check does not apply to it (`detectLanguage` already accepted the text).

**Country source language** (`sourceKind: 'countryBareName'`: Tier 1's country fallback took the bare `name` as language `L`, Section 3.2).
- `L` is excluded from the fill targets, like any source language, and gets no copy-back. Whether `name:L` gets a value follows the same test as for a detected language: would the value depend on `name` really being in `L`?
  - **Latin-script `L` outside `RESPELLING_LATIN_TARGETS`**: it would not (as for a detected language, above), so `L` gets the source text **as-is**, unless `--target-langs` leaves `L` out or `L` is present (step 1's test).
  - **`L` in `RESPELLING_LATIN_TARGETS`**: `L` gets nothing: `name:L = name` would claim that `name` is in `L`. A country source counts as known, so the other four of the five are filled from `L` normally. For `sr`, Section 3.4 step 4 applies the same rule.
  - **Non-Latin-script `L`**: `L` gets nothing, for the reason given for a non-Latin-script detected language.
- The write: a guarded direct write, no `transliterate()` call, key `name:L` (`name:L:x-translit` under `--prefixed`), value the source text (the bare `name` after `normalizeText`), `countsFor` `L`. It is an as-is copy, like the detected language's above: it never reaches a bucket, and step 4's check does not apply to it (Tier 1 already checked the text with `validateLanguage(L, …)`).

`RESPELLING_LATIN_TARGETS` is one named constant. It must equal the set of Latin-script targets `to` ≠ `from` for which `spellingAffects({ from, to })` is `false`, taking a Latin-script `from` outside the set (e.g. `pl`). Plan Task 6 has a test that fails if a library update changes the set.

**Buckets.** Fills are grouped in memory by each fill's own `(fromLanguage, toLanguage)`, not by feature: one feature's fills can land in different buckets (Section 3.5). A bucket holds:
- two index-aligned arrays: source texts, and targets `{ osmType, osmId }` (no language per entry: the bucket implies it);
- its one tag key, stored once. The key depends only on `toLanguage` and `--prefixed`, and `core/gap-analyzer` decides it (Section 7.1).

**Flush triggers.**
- A bucket flushes when it reaches `--batch-size` entries.
- The direct-write queue flushes when it reaches `--batch-size` entries. It counts entries, not features: one feature can add several.
- Every `--batch-size` features: flush everything, then save the checkpoint (Section 3).

A feature adds at most one entry per bucket, so a bucket reaches `--batch-size` no earlier than while the N-th feature is handed over; it then flushes itself just before the every-N flush, which finds it empty. That is harmless. **Implement the per-bucket threshold anyway, exactly as described, with the single shared `--batch-size`; do not add a separate setting.**

**Flushing a bucket.**
1. Call `transliterate(texts, { from, to, spelling: 'established' })` once for the whole batch.
2. Check the reply before writing anything. If the call throws, or returns a different number of results than texts, none of its results is used (pairing them with targets by index could put values on the wrong features). Instead, retry the batch one text at a time: call `transliterate([text], { from, to, spelling: 'established' })` for every text of the batch, in batch order, each call finishing before the next one starts.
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
- `$2`: OSM IDs. `$3`: the one tag key this statement writes. `$4`: the values.
- `$1` MUST be cast to `char(1)[]`, the column's type (Section 6). With `text[]`, the `(osm_type, osm_id)` index can no longer be used for the join, and every flush may scan the whole table (plan Task 13 tests it). The read query has the same trap (Section 7, `adapter/postgres`).

**Guard.** `AND NOT (f.tags ? $3::text)` skips every row that already has the key. The one exception, the unguarded write, is the plain `name:sr` value of Section 3.4 step 3: the same statement with that clause removed, because it must be able to replace a wrong-script value. Every other write keeps the guard, including `name:sr-Cyrl`, `name:sr-Latn:x-translit`, copy-backs and as-is copies.

**One statement writes exactly one tag key, and lists each feature at most once.** This holds for every write, from buckets and from the direct-write queue alike: when several rows of the `FROM` list match the same target row, `UPDATE … FROM` applies only one of them, silently.
- Buckets satisfy the rule by construction (one key per bucket, at most one entry per feature).
- The direct-write queue can hold several entries for one feature, so it is grouped by key and guard flag (below).
- The write function also rejects any batch that lists a feature twice, as a safety net.

**Direct-write queue.** It holds every write that never calls `transliterate()`: Section 3.4 steps 2–3's Serbian values, copy-backs (Section 3.2), and as-is copies (above). There is one entry per write: `{ osmType, osmId, key, value, guarded, countsFor }`. `countsFor` is the language whose summary total the write adds to, and is `null` for the `name:sr-Cyrl` backup.
- It flushes on the same schedule as the buckets, but never as one statement. Entries are grouped by `(key, guarded)`, and each group is written with its own statement of the shape above: guarded groups keep the clause, the unguarded group drops it.
- The guard flag is part of the grouping, so that each statement has a single flag whatever the queue holds. Each group lists each feature once, because no feature queues two direct writes with one key.

**Write order (a data-safety rule, not style).** When one flush covers several groups, the `transliterate()` calls may run at the same time, but the writes go out strictly one at a time, each awaited, in this order:
1. every bucket's statement, in the order the buckets were first filled;
2. the direct-write queue's guarded groups, in any fixed order (e.g. the order their keys first appeared);
3. last of all, the unguarded group.

Why: the guarded `name:sr-Cyrl` write keeps the Cyrillic original that the unguarded `name:sr` write replaces. A run stopped after the overwrite but before the backup would lose the original for good (the next run would find a valid Latin `name:sr` and stop at Section 3.4 step 1); stopped between the two in this order, the next run simply repeats step 3. Two more rules keep this true:
- A feature's direct writes are added to the queue together, and the size threshold is checked only after all of them are in, so a feature's backup and overwrite are never split across two flushes.
- Statements are sent strictly one at a time (Concurrency, below).

No transaction is needed.

**Concurrency.**
- `--concurrency` above 1 runs the `transliterate()` calls of a flush on a worker-thread pool. Scanning features and queueing stay single-threaded: only the main thread ever touches the queues.
- Workers only compute and hand their results back. The main thread performs every write. Workers never open a database connection.
- **Database writes are never parallel**: the main thread sends one statement at a time, in the order the engine hands them over, and waits for each to finish. At most one write is in flight, even across different languages or features.
- `core/transliteration-engine` knows nothing about worker threads. Its caller hands it a `transliterate` function: a pool-backed one when `--concurrency` is above 1, the library's own otherwise (Section 7.1).

### 3.4 Serbian output (`name:sr`)

The library only understands Latin-script Serbian, while OSM data often writes Serbian in Cyrillic.

**`findSerbianVariant(feature, extraCandidate?)`**, in `core/name-variants`. Of the tags, it looks only at Cyrillic ones (its step 1 below), never for a valid Latin tag: that is `resolveLanguageVariant(feature, 'sr')`'s job. Section 3.1, "Serbian source lookups", lists its callers.

A value's **conversion** is `normalizeText(toLatin(value))` (`toLatin` = `SerbianTransliteration.toLatin`), so the text checked is exactly the text returned, and later written or transliterated. (`toLatin` can return unnormalized text even for a normalized value: it passes combining marks through.)

1. Collect candidates exactly as in Section 3.1 item 1, for base `sr` (the same `:` exclusion and blank skip). Keep those that are `isCyrillicScript` (below) **and** whose conversion passes `validateLanguage('sr', …)` (`toLatin` leaves letters outside the Serbian alphabet as they are). Any other candidate is dropped as if it were not there.
2. If several remain, apply the shared tie-break (Section 3.1 item 5), implemented once for both functions.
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

Deciding what may be converted is a different question from deciding what must be preserved, so these are separate tests. None of them is `SerbianTransliteration.isCyrillic`: it returns `false` for Cyrillic letters outside the Serbian alphabet, and `true` for mixed text. A modifier letter (`\p{Lm}`, script Common, e.g. the ʻokina) is a letter but not a Latin one, so a test requiring every letter to be Latin would miss a Latin name that contains one.

**The `name:sr` decision**, made for every feature.
- Steps 1–3 depend only on the feature's own tags and its region, not on Section 3.2's result. Only step 4 uses that result, and it produces nothing when there is none.
- Whenever step 2 finds a value, Section 3.2 has a primary source, so a whole-feature skip gets nothing from this section. When step 2 passed `name`, Tier 1 makes the same `findSerbianVariant(feature, name)` call (attempt (b) or (c), Section 3.2), so the primary source is that same value unless `L`'s own tags gave the source first. Otherwise step 2's value comes from a Cyrillic `name:sr*` tag, which Tier 4 can use too (Section 3.1, Serbian lookup 3).
- If `--target-langs` is given and leaves out `sr`, this section produces nothing for any feature: no `name:sr`, `name:sr-Cyrl` or `name:sr-Latn:x-translit` write, and no `(…, 'sr')` fill. Nothing else depends on its outcome, so the steps need not even run.

Otherwise:

1. **Already done** → produce nothing and stop, when any of these holds:
   - `resolveLanguageVariant(feature, 'sr')` returns a value (an existing `name:sr*` tag is already valid Latin);
   - some candidate collected as in Section 3.1 item 1 for base `sr` has a Latin letter (`hasLatinLetter`, above), even though it fails `validateLanguage('sr', …)`: a human Latin-script spelling the library does not accept, or a value that mixes Latin with another script, is never replaced by a conversion. Neither is a source: Section 3.1's lookups still see only what `resolveLanguageVariant` and `findSerbianVariant` return;
   - the feature has `name:sr-Latn:x-translit`, whether or not `--prefixed` is given (checked explicitly: `resolveLanguageVariant` never sees `:x-translit` keys, Section 3.1).
2. **Look for a Serbian value.** Call `findSerbianVariant(feature, name)` only when ALL of these hold; otherwise call `findSerbianVariant(feature)`:
   - the feature has a `name`;
   - `sr` is in the region's `default_language` list, cleaned up exactly as Tier 1 cleans it. The region and raw value are the same ones Tier 1 uses (the feature's own tag when it qualifies as its own region, otherwise the shared once-per-feature `core/boundary-index` result), not taken from Section 3.2's result. The country fallback does not count as a region.
   - either the region is single-language (Section 3.2, Tier 1: the list names only `sr`), or `isCyrillicScript(name)` is true.

   Why the last condition: in a multilingual region a Latin `name` could be in any of the listed languages, so copying it into `name:sr` could write a wrong-language value, while a Cyrillic `name` is a strong sign of Serbian wherever `sr` stands in the list. Tier 1 takes `name` as Serbian under exactly the same conditions (Section 3.2: attempt (b) when `sr` is `L`, attempt (c) when it comes later), which keeps `name:sr` and the primary source in agreement (above). The two must never drift apart: the region clean-up and this condition are implemented once, and Tier 1 and this step both call that code (Section 7, `core/language-resolver`). Known limit, accepted: when another Cyrillic-script language is also in the list, a Cyrillic `name` in that language is converted into `name:sr` too (the original kept in `name:sr-Cyrl`) as long as its conversion is valid Serbian Latin, and Tier 1 takes it as the Serbian source as well.
3. **Write the value found**, as-is (no `transliterate()` call), as direct writes. Every value written here (`latin`, and `cyrillic` for the backup) first goes through `normalizeText`, as for the copy-back:
   - **Without `--prefixed`**:
     1. If a `cyrillic` field is present: a guarded `name:sr-Cyrl` = `cyrillic` (the backup; `countsFor` `null`).
     2. Then an unguarded `name:sr` = `latin` (the overwrite; `countsFor` `sr`).
     The backup must reach the database before the overwrite. List it first; Section 3.3's write order is what guarantees it.

     **Nothing may be lost to the overwrite.** Check this before producing any entry. If the feature's `name:sr` value has any Cyrillic letter (`hasCyrillicLetter`, whether or not it is Serbian or convertible), call it `old`. `old` must survive in `name:sr-Cyrl`. Let `kept` be what `name:sr-Cyrl` will hold afterwards: its current value if the feature has that key at all (whatever the value, even a blank one: the guard only asks whether the key exists), otherwise the `cyrillic` field the backup is about to store. With neither, there is no `kept`.
     - If there is no `kept`, or `normalizeText(kept)` ≠ `normalizeText(old)`, produce **no entry at all** from this step (neither backup nor overwrite) and leave `name:sr` and `name:sr-Cyrl` exactly as they are. Nothing is reported for it.
     - When there is no `old` (no `name:sr` tag, or its value has no Cyrillic letter), there is nothing to protect: produce the entries above (only the overwrite when there is no `cyrillic` field).

     The check covers Cyrillic text only. A `name:sr` with any Latin letter never gets here (step 1 stops first), and one with neither Latin nor Cyrillic letters (another script, no letters, or blank) is overwritten with no backup: it is the wrong-script value the unguarded write exists to replace.
   - **With `--prefixed`**: only a guarded `name:sr-Latn:x-translit` = `latin` (`countsFor` `sr`). `name:sr` is never touched, so there is no backup and no check.

4. **Fallback fill.** When step 2's call returned nothing (this includes a Latin `name` that step 2 deliberately did not pass), and Section 3.2 found a primary source:
   - Produce an ordinary fill from the primary source's language and text. It goes into the `(from, 'sr')` bucket with the ordinary guarded write, not step 3's unguarded one.
   - Key: `name:sr`, or `name:sr-Latn:x-translit` under `--prefixed` (not the generic `name:<lang>:x-translit`).

   Even with a primary source, step 4 produces nothing in two cases. They never apply together:
   - **The primary source is itself `sr`, and was not detected** (through the country fallback, when no region language was found at all, so step 2 did not pass `name`). Produce nothing: `transliterate()` refuses `from === to`, and writing the source into `name:sr` would be the copy-back the country fallback never makes (Section 3.3, "Country source language").
   - **The primary source is detected and Latin-script.** Produce nothing, neither a fill nor a direct write: the same rule as for `az`, `lt`, `lv` and `sq` (Section 3.3, "Detected source language"). This includes a detected `sr` (the library's `sr` is Latin-script).

### 3.5 Per-script source selection

For a non-Latin target script, Section 3.3 fills from an existing tag in that same script when the feature has one, instead of the primary source: same-script languages share more orthographic conventions.

**The Latin script never takes its source from a tag**, so every Latin-script target is filled from the primary source: a feature's Latin-script tags in a non-Latin region are usually romanizations or exonyms, which `established` would only copy.

**The map** is built once per feature, and only when there is a primary source. It is built from the feature's tags before this run's fills are written; fills produced later in the same run never feed back into it.
1. The primary source's own script (`languages[primary.language].script`) maps to the primary source itself. Nothing else can win that script.
2. Go through the other languages of the 52 *whose script is not `'Latn'`*, in Tier 4 order. If `resolveLanguageVariant(feature, code)` returns a value, and that language's script has no entry yet, map the script to that language and its value. Latin-script languages are never added, Serbian included, so nothing Section 3.4 finds ever enters the map.
3. A language present only through a marker is not added (it is machine output).

**Lookup for a target `T`**: if the map has an entry for `languages[T].script`, fill from it. Otherwise fill from the primary source. Section 3.3 decides whether `T` is filled at all.

## 4. Feature Scope

**Named**: the feature has a `name` key, or any key that starts with `name:` (`name:etymology` included), or both. This is a plain test of which keys are present, whatever their values (blank too).

`key=*` below means "the key is present, with any value". In scope by default: named features with at least one of these:
- `place=*`
- `boundary=administrative` (this exact value; other `boundary` values don't qualify)
- `natural=*`
- `highway=*`
- `waterway=*`, and relations tagged `type=waterway` even without a `waterway` tag
- `historic=*`
- `leisure=*`
- `man_made=*`
- `aeroway=*`, `railway=*`

Only with `--include-poi`: `amenity=*`, `shop=*`, `tourism=*`, `office=*`, `craft=*`, `healthcare=*`. A feature that also matches a default class is in scope regardless of the flag.

The list is closed, not illustrative. The import config (plan Task 9) imports only `type=multipolygon`, `type=boundary` and `type=waterway` relations, so no other kind of relation is ever in scope. Disputed or contested territories get no special handling.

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
- Only the normalized list is used afterwards, and it is what the checkpoint stores and compares.
- A list that names all 52 counts as not giving the flag at all (both mean "all 52").

**Other validation, errors and exit codes.**
- `--batch-size` and `--concurrency` must be whole numbers of at least 1. Anything else is a startup error that names the flag, before the database is touched.
- Unknown flags and stray positional arguments are errors.
- Error messages go to stderr.
- Exit code 0 after a clean finish and after `--help`. Exit code 1 after any error: invalid flags, a flag mismatch with the saved checkpoint, or any failure that stops the run (Section 3). Skips never change the exit code.

**End-of-run summary** (stdout):
- **Names filled per language.** Each total is the sum of the actual affected-row counts of that language's statements, not the number of entries queued or attempted.
  - This includes `sr` (from `name:sr` / `name:sr-Latn:x-translit`), copy-backs, and as-is copies, each under its own language and added to that language's fills.
  - The `name:sr-Cyrl` backup counts for nothing: it preserves a value, it doesn't fill a language.
  - Every statement writes one key, so each statement's count goes to one language at most (a bucket's `toLanguage`, a direct-write group's `countsFor`).
- **Skips per reason**: failed validation; no usable source (whole-feature skip: such a feature gets no write at all, Section 3.3); empty transliteration result (the call worked but gave nothing to write, Section 3.3); transliteration error (the text's own `transliterate()` call failed, Section 3.3). Transliteration errors are also listed per language pair, only if there are any.
- **Only if there are any**: the administrative entries ignored for lacking an OSM ID or a usable `admin_level`, per `admin_level` (Section 7.1 step 3); and, under the name "country", the features for which no country boundary could be read (Section 7.1 step 5).
- Skips are not logged one by one during the run, except transliteration errors: each is reported on stderr as it happens (Section 3.3, at most 10 lines per language pair). Otherwise only these counts are reported.
- The counters live in memory only, not in the checkpoint. After a resumed run, the summary covers only the work done since the resume, and says so at the top.

## 6. Architecture & Tech Stack

- **Language**: TypeScript, two versions side by side (plan Task 1):
  - TypeScript 6 is the `typescript` package (an alias of `@typescript/typescript6`), which tsdown uses to build the type declarations.
  - TypeScript 7 (`@typescript/native`, an alias of `typescript@7`) provides `tsc`. Neither tsdown nor vitest checks types, so type checking is its own step: `tsc`, run as `npm run typecheck`.
- **Runtime**: Node.js, latest version, ESM.
- **osm2pgsql**: latest version.
- **`TESTED_WITH.md`** (repository root; written in plan Task 10 and updated whenever something changes) records the exact versions the tool is built and tested against: Node.js, osm2pgsql, PostgreSQL, PostGIS, GEOS and Nominatim, plus the import style Nominatim was built with.
- **Nominatim**: the latest version that passes the plan's contract test (Task 11), recorded in `TESTED_WITH.md`. The test exists because `/details`, which `adapter/nominatim` reads, is a debugging endpoint whose output may change. There is deliberately no startup version check: a changed output format makes the next request fail through Section 7.1's normal-reply rules.
- **Nominatim must be imported with the `extratags` style**, which keeps each boundary's `default_language` in the `extratags` of `/lookup?…&extratags=1` (Tier 1 relies on it). With another style nothing fails, but no region is ever found. The style is recorded in `TESTED_WITH.md`; plan Tasks 10 and 11 check it.
- **CLI argument parsing**: Node's built-in `util.parseArgs`; no CLI framework.
- **HTTP**: Node's built-in `fetch`; no HTTP client.
- **Database**: the `pg` package. PostGIS must be enabled before the `osm2pgsql` import.
- **Database schema contract**: a single table, `features`, produced by an `osm2pgsql` flex import. The flex config is in the plan (Task 9, `import/features.lua`, which also ships in the published package). This spec depends only on the table's shape, not on how it is produced:
  - `osm_type char(1)` (one of `N`/`W`/`R`), `osm_id bigint`, `tags jsonb`, and `geom geometry` with a declared SRID of **4326** (plain longitude/latitude, set with `projection = 4326` in the config; not the flex default 3857). The point Nominatim needs is then read directly, with no `ST_Transform`.
  - Why not 3857: for a non-point geometry column whose SRID is not 4326, `osm2pgsql` adds an import trigger that silently drops every row whose `ST_IsValid(geom)` is false, and a ring valid in 4326 can become invalid in 3857. In 4326 no such trigger is created, and a broken shape is the read query's business (Section 7, `adapter/postgres`). Plan Task 10's smoke test checks that such a row survives.
  - `geom` may be NULL: `osm2pgsql` leaves it NULL when it can't build the shape. The config deliberately keeps such rows, because they may be boundary relations carrying their own `default_language`.
  - Every feature in the extract that the config imports is a row. No import step may drop a row because of its geometry.
  - A closed way is stored as a polygon only when it is an area. An explicit `area=yes` or `area=no` decides first. Without one, tag rules decide: roads, railways, rivers and other linear classes stay lines, and every other in-scope class is an area (the rules are in plan Task 9). The point sent to Nominatim must lie on the feature itself, which a linear feature stored as a polygon can't guarantee; an area stored as a line is the smaller error.
  - The table's only index is on `(osm_type, osm_id)`, forced with `create_index = 'always'` (without it, an import with `--slim --drop`, as the plan's, builds none).
  - osm2pgsql's default GIST index on `geom` is switched off (`indexes = {}`): nothing searches by shape.
- **Transliteration**: `transliterate-any-to-any` (Section 1).
- **Serbian Cyrillic→Latin**: `@baxvis/serbian-transliteration`, latest version, for `SerbianTransliteration.toLatin` only (Sections 3.1 and 3.4). Its `isCyrillic` is not used. The script tests are the tool's own (Section 3.4, "Script tests").
- **Text normalization** (`core/normalize`):
  - `normalizeText(text)`: Unicode NFC + trim leading/trailing whitespace. Applied to every `name` and `name:<tag>` value as it is read, and to every Serbian conversion (Section 3.4), before any check (Section 3, "Normalized on reading"), and again, as a no-op safety net, in the engine's normalization of each fill's text (Section 7, `core/transliteration-engine`). Also used on the values Section 3.4 step 3 writes, and by its "nothing may be lost" comparison.
  - `normalizeForComparison(text)`: `normalizeText` + `.toLowerCase()`. Used only for comparisons (Section 3.1's tie-break, Tier 2), never on text sent to `transliterate()`.
- **Build**: [`tsdown`](https://github.com/rolldown/tsdown), with three *named* entries (plan Tasks 1 and 17), so that the built files sit flat in `dist/`: `dist/index.mjs` (library), `dist/cli.mjs` (executable) and `dist/transliteration-worker.mjs` (worker), plus shared chunks next to them. With a plain list of files instead of names, the worker would land in `dist/adapter/`, where the pool's default path cannot find it.
- **Testing**: [`vitest`](https://vitest.dev).
  - `core/` works on plain objects and needs no database, network or worker thread (the engine is handed `transliterate`, `write` and `warn`, Section 7.1), so it is unit-tested with no setup or teardown.
  - `adapter/postgres` is integration-tested against a disposable database built from the plan's `test/setup.sql` (a smoke test checks that file against a real `osm2pgsql` import, plan Task 10).
  - Tests that need the built files in `dist/` (the worker-pool tests and the CLI's child-process tests) run only after a build, as integration tests (plan Tasks 1, 15, 17).
- **Library exports** (`src/index.ts`):
  - `planFeature` (Section 7.1): a single pure function that runs Section 3's per-feature algorithm, up to the script check (below). It takes a feature; its already-resolved location (boundary chain, possibly empty; country code, possibly absent); and the two options that change its output (`--prefixed`, `--target-langs`). It returns the fills, the direct writes, and the whole-feature-skip flag. It queues nothing and touches no database, network or state.
  - The types `Feature`, `FeatureLocation`, `BoundaryChainItem`, `PipelineOptions`, `PipelineResult`, `Fill` and `DirectWrite`, each exactly as in Section 7.1.
  - Its fills are *before* Section 3.3's script check, which belongs to the non-public engine. A library user who wants only the fills that would really be queued must filter them with `validateLanguage(fill.fromLanguage, fill.text)`.
  - `adapter/postgres`, `adapter/nominatim` and `adapter/transliteration-pool` are not part of the public surface; the CLI is their only consumer.

## 7. Module Breakdown

What each module owns. The algorithms are in Section 3; the shapes passed between modules are in Section 7.1.

- **`core/normalize`**: `normalizeText` and `normalizeForComparison` (Section 6). Pure, with no other dependencies. Used by `core/name-variants`, `core/language-resolver`, `core/gap-analyzer` (Section 3.4 step 3's values and check) and `core/transliteration-engine`.
- **`core/boundary-index`**: a small pure function. It walks the chain and returns the first `defaultLanguage` that is not blank, as raw tag text: not split, trimmed, lower-cased or stripped. It has no cache of its own (`adapter/nominatim` caches the lookups). It is called once per feature (by `planFeature`), and its result goes to both `core/language-resolver` (Tier 1) and `core/gap-analyzer` (Section 3.4 step 2); neither of those calls it itself.
- **`core/country-languages`**: the country table (Section 3.2), plus a lookup that returns nothing for a missing or unknown code. Plain data, built once from CLDR (plan Task 5), never fetched at run time. Used only by `core/language-resolver`.
- **`core/name-variants`**: `resolveLanguageVariant` (Section 3.1), `findSerbianVariant` (Section 3.4), the tie-break they share, and the script tests (Section 3.4, "Script tests").
- **`core/language-resolver`**: Section 3.2 in full, all four tiers. It takes the feature, `core/boundary-index`'s result and the feature's `countryCode`, and uses `core/country-languages`, `core/name-variants` and the library's `detectLanguage` (its errors caught). It returns `{ language, text, sourceKind }`, or nothing for a whole-feature skip. It is pure and keeps no counter; the caller counts. It also exports, for `core/gap-analyzer`, the code that Tier 1 and Section 3.4 step 2 share: the region clean-up (`L`, the cleaned list, the single-language test) and the test for taking the bare `name` as Serbian.
- **`core/gap-analyzer`**: works out everything that should be written for one feature and returns it as plain data, fills and direct writes. It queues nothing. Its five jobs:
  1. the targets the feature is missing (Section 3.3), using `core/name-variants` to see what is present;
  2. the `name:sr` decision (Section 3.4), kept outside that per-language loop. For step 2's region check it takes the region's raw `default_language` (it never calls `core/boundary-index` itself), cleans it up and decides whether to pass `name` with the code `core/language-resolver` exports for this, never with a copy of the rule, and without relying on `core/language-resolver`'s return value;
  3. the copy-back write (Section 3.2), as a guarded direct write, never beside an existing `name:L:x-translit` marker;
  4. the per-script source map (Section 3.5), used for every fill except Section 3.4 step 4's `sr` fill, which always uses the primary source; and the rules for a detected or country-chosen source language (Section 3.3, "Detected source language" and "Country source language"), whose as-is copies are guarded direct writes;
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
    - The `ST_IsValid` guard is needed because `ST_PointOnSurface` can raise an error on a broken shape instead of returning NULL. A NULL `geom`, a NULL point or a broken shape must never fail the read or drop the feature: the row is returned with `lat` and `lon` null.
    - **The antimeridian.** PostGIS treats 4326 coordinates as a plane, so a polygon mapped across ±180° without a split is read the long way round the world, and its plain point can land on the other side of it. So for a shape wider than 180° of longitude, the point is computed on `ST_ShiftLongitude(geom)` instead, where such a shape is continuous, and `ST_WrapX(…, 180, -360)` moves the point back into −180..180.
    - The shifted shape is used only when it is at most 180° wide and valid. Otherwise the plain point stays (a shape split correctly at ±180° is invalid once shifted, and already gets a plain point on itself).
  - **Paging**: keyset pagination. Each page is its own short query, `WHERE (osm_type, osm_id) > ($1, $2) … ORDER BY osm_type, osm_id LIMIT …`. Never use a server-side cursor: it would keep one transaction open for the whole run. `$1` is left untyped or cast to `char(1)`, never to `text`: with a `text` cast the `(osm_type, osm_id)` index can't be used to jump to the position, so every page would start again from the table's first row (plan Task 12 tests this).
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
    The function trims and upper-cases the code it is given and sends the result as `$1`. It returns nothing when no row matches; otherwise `{ id: 'R' + osm_id, defaultLanguage? }`, where `defaultLanguage` is the raw tag text, left out when the tag is missing. When several rows match, the lowest ID wins. The row's `geom` does not matter: a NULL `geom` is still found. `adapter/nominatim` calls it at most once per country code per run (Section 7.1 step 5).
  - **Checkpoint table** `osm_transliterator_checkpoint`: create, read (saved position and flags), overwrite, delete (Section 3). Its exact definition is in the plan (Task 13), and the database itself enforces that it never holds more than one row. This table is the only object the tool ever creates in the database. Apart from the index that comes with its primary key, the tool creates no indexes, functions, views or temporary tables.
  - IDs read from `bigint` columns (features and checkpoint) are returned as numbers (Section 7.1).
  - It offers `close()` for its connection pool; `cli` calls it when the run ends, whether it finished or failed.
- **`adapter/nominatim`**: builds each feature's `{ chain, countryCode? }` exactly as in Section 7.1 (`/reverse` at `zoom=15&layer=address`, `/details`, the country step, `/lookup`). For the country step it is handed a `findCountryBoundary` function when it is created (`cli` passes `adapter/postgres`'s). It owns its caches (`place_id` → `/details` data; boundary `id` → `default_language`; `country_code` → country boundary or "none", both outcomes). Only step 1's `/reverse` runs for every feature; every other call is cached. It offers its counts (ignored entries per `admin_level`; "country") to `cli`. Never called for a feature without coordinates (`cli` skips the call).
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

Everything under `core/` works on plain `{ osmType, osmId, tags }` objects, never needs coordinates (the read query's `lat`/`lon` only decide whether and where to call `adapter/nominatim`), and knows nothing about worker threads or SQL. Only `adapter/postgres` and `adapter/nominatim` talk to external services.

### 7.1 Interfaces between modules

These are the exact shapes the modules hand to each other. Where Sections 3.2–3.5 say the algorithm "queues" a fill or a write, `planFeature` *returns* it, and `core/transliteration-engine` does the actual queueing.

**`FeatureLocation`** = `{ chain, countryCode? }`. Built by `adapter/nominatim`; passed by `cli` to `planFeature`. A feature with no coordinates, or one for which `/reverse` reports no data, gets `{ chain: [] }`: an empty chain and no country code.

**Chain** (`BoundaryChainItem[]`, walked by `core/boundary-index`): items `{ id: string, defaultLanguage?: string }`, nearest boundary first and outermost last, administrative boundaries only. An empty array means "no hierarchy".
- `id` = the OSM type letter followed by the OSM ID, e.g. `R2618211`. Never Nominatim's `place_id`, which differs between installations and changes on re-import. `id` is also the key of the `default_language` cache (step 6).
- `defaultLanguage` = the raw text of the boundary's `default_language` tag, exactly as found; left out when the boundary has no such tag. Splitting, trimming, lower-casing and suffix stripping happen only where the value is used, in the one clean-up that Tier 1 and Section 3.4 step 2 share (Section 7, `core/language-resolver`); never in `adapter/nominatim` or `core/boundary-index`.

**`countryCode`** = the top-level `country_code` of step 2's `/details` reply (or, when step 1 got the synthetic country result, that result's `address.country_code`), trimmed and lower-cased; left out when missing or blank. It is read for every feature that reaches step 2, whether or not step 5 runs and whether or not step 5 finds the country's boundary. `adapter/nominatim` does nothing else with it; only Tier 1's country fallback interprets it.

**Building the location**, for a feature with coordinates (a feature without them never gets here; Section 3). Every request URL is `--nominatim-url`, with any trailing `/` removed, plus the path.

1. `GET /reverse?lat=<lat>&lon=<lon>&zoom=15&layer=address&format=jsonv2`.
   - Never drop these two parameters. At the default zoom, `/reverse` answers with the street or POI nearest to the point, whose address can be across a border. At `zoom=15` it returns the smallest address area containing the point, or a place node inside that area (accepted), and it loses no level that Nominatim's default address-level settings put in an address (keep those defaults). `layer=address` keeps out non-address features such as a surrounding park or lake.
   - **No data**: the reply has HTTP status 200 and its `error` field is exactly the string `Unable to geocode` (plan Task 11's contract test confirms status and text). Return `{ chain: [] }` and stop for this feature.
   - Everything else that carries an `error` field (an object, or another text), or comes with a status other than 200 (even with the exact no-data text), is a real failure and stops the run. A real error must never be mistaken for an empty hierarchy.
   - **The synthetic country result.** When Nominatim's data has nothing at the point but the point lies in its country grid (common on regional extracts), it answers with a normal reply of exactly this shape: a JSON object with no `error`, no `place_id`, no `osm_type`/`osm_id`, `category` `place` and `type` `country`. Any other reply without `place_id` stays a real failure. For it: skip `/details` and steps 3–4 (the chain gets no boundary entries); take `countryCode` from the reply's `address.country_code` (trimmed and lower-cased; left out when missing or blank); then run steps 5 and 6 with that code. It must come with HTTP status 200, like every normal reply.
   - Otherwise take the reply's `place_id`.
2. `GET /details?place_id=<place_id>&addressdetails=1&format=json`, and read the reply's `address` list (`/reverse`'s own `address` has no OSM IDs). `place_id` is fine here: it is never stored.
   - Every entry has `class`, `type`, `rank_address` and a boolean `isaddress` (step 3). Entries that stand for an OSM object also have `osm_type`, `osm_id` and `admin_level` (a real level only on an administrative boundary).
   - The reply also has a top-level `country_code` (used in step 5, and returned as `countryCode`).
   - Cache by `place_id` what steps 3–5 read (the `address` list and `country_code`), and make this call only when the `place_id` is not cached yet.
   - Steps 3–6 still run for every feature, cached or not, so the counts below still count features.
3. First drop every entry whose `isaddress` is not `true` (a candidate Nominatim did not select for the address), before any other filtering, ordering or counting. Dropped entries are not counted. Then keep only entries with `class` = `boundary` and `type` = `administrative`.
   - Ignore any of those with no `osm_id` or no numeric `admin_level`. That is expected, not an error, but never silent: count every ignored entry under its `admin_level` ("unknown" when there is no numeric one), for `cli` and the summary (Section 5).
   - Exception, for counting only and only for entries without `osm_id`: an entry with `admin_level` 2 and no `osm_id` is the country. Step 5 reads it separately and counts for itself, so drop it here without counting.
   - An entry with `admin_level` 2 that does have an `osm_id` is not ignored: it stays in the chain like any other boundary, and step 5 is skipped.
   - Sort what is left by `admin_level`, largest number first, comparing as numbers (it may come as text). Use a stable sort, so entries with the same level keep Nominatim's order.
4. Make one chain item per remaining entry: `id` = the type letter (`N`, `W` or `R`) followed by `osm_id`. If the type comes spelled out (`relation`), convert it to the letter.
5. **The country.** The address list usually gives the country without an ID (step 3 drops it), yet country relations often carry `default_language`, so the country gets its own step:
   - Skip this step if step 3 kept an entry with `admin_level` 2: it has an ID and is already in the chain.
   - Otherwise read `country_code` (from `/details`, or from step 1's synthetic country result). If it is missing or blank, there is no country item: count the feature under "country" and go on.
   - Look the code up in the country cache. If it is not there, call `findCountryBoundary(country_code)` (`adapter/postgres`, Section 7, handed in when the adapter is created) and cache its outcome under the code, found or not. If the call rejects, that is a real failure and stops the run.
   - The outcome depends only on the country code and the imported `features` table, so every feature of a country gets the same country item, in any processing order and after any restart. That is why the country is not asked from Nominatim: `/reverse` at the country zoom answers for the feature's own coordinates, so near a border it can give the neighbouring country.
   - If there is a boundary, add `{ id, defaultLanguage }` as the last chain item (`defaultLanguage` left out when the relation has none), and store its `default_language` in step 6's cache under that `id`, so that step 6 never asks `/lookup` about it. If there is none, add nothing and count the feature under "country". Count every feature that ends up without a country item, including when the outcome came from the cache.
6. For every chain `id` not yet in the `default_language` cache, look up its `default_language`. Make one `GET /lookup?osm_ids=<id>,<id>,…&extratags=1&format=jsonv2` call for all of this feature's uncached IDs (Nominatim accepts at most 50 IDs per call; split the call if there are more).
   - Always pass `format` explicitly: `/lookup` may default to XML.
   - Match each result to its `id` by the result's own `osm_type` and `osm_id`, not by its position. In `/lookup` results the type is usually spelled out (`relation`, `way`, `node`), so convert it to its letter first.
   - Read `extratags.default_language` and cache it under that `id`. A boundary with no `default_language`, or with no result at all, is cached as "has none", so it is never looked up again. A `default_language` that is present but blank is cached and passed on exactly as found; `core/boundary-index` is what skips it.
   - Then fill each chain item's `defaultLanguage` from the cache.

**Entries without an ID.** Ignoring (and counting) them is the normal handling at every level. If administrative entries below the country level generally lacked IDs, this design could not read `default_language`: the plan's contract test (Task 11) checks this before anything is built on it, and its fallback is a different design. The country is handled by step 5; when `features` has no relation that step 5 can find, the country's `default_language` cannot be read, and the "country" count shows for how many features.

**A normal reply** has HTTP status 200, and is:
- for `/reverse`: a JSON object with a `place_id`, or exactly step 1's "no data" reply, or exactly step 1's synthetic country result;
- for `/details`: a JSON object with an `address` list whose entries each carry a boolean `isaddress`. An empty list is normal: it gives no boundary entries, and step 5 still looks for the country;
- for `/lookup`: a JSON array.

Anything else is a real failure and stops the run. The error message names the request and what was wrong (for an `error` object, including its `code` and `message`); `cli` then puts the feature's type letter and ID in front of it. Real failures include:
- a timeout;
- any reply with an HTTP status other than 200, whatever its body (with or without an `error` field, even the exact "no data" text);
- a reply that isn't valid JSON;
- a JSON reply of the wrong shape (e.g. a `/details` reply with no `address` list);
- an `error` field in a `/details` or `/lookup` reply;
- in a `/reverse` reply, an `error` field that is anything other than the exact string `Unable to geocode` (an object, or another text).

**Timeout**: every request `adapter/nominatim` makes (`/reverse`, `/details` and each `/lookup`) has the same fixed timeout of 60 seconds, not configurable (deliberately generous: a timeout stops the run).

**`planFeature(feature: Feature, location: FeatureLocation, options: PipelineOptions): PipelineResult`** (exported from `src/index.ts`, Section 6):
- `options` = `{ prefixed, targetLangs }`; `targetLangs` is already normalized (Section 5), or absent, meaning all 52.
- `fills`: one item for every `(feature, target language)` to be filled by transliteration. `key` is the final tag key, already reflecting `--prefixed` and Serbian's special keys (Section 3.4 step 4).
- `directWrites`: the direct-write entries of Section 3.3.
- `noPrimarySource`: `true` for a whole-feature skip, `false` otherwise. When it is `true`, `fills` and `directWrites` are both empty (Section 3.3). Counting whole-feature skips is the caller's job.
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
