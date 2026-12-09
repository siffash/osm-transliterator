# osm-transliterator — Spec

Implementation spec, one file per section, followed by the user reference (Sections 9 and 10, which the README links to); this file holds the Terms and the index. "Plan" = `docs/plan/` (one file per task, index in `docs/plan/README.md`). Section, step and item numbers are stable: the plan cites them.

## Terms

- **The 52 / supported language**: a code in the Tier 4 list (Section 3.2). That list is the tool's only list of supported languages.
- **Blank**: empty or whitespace-only (reading rule in Section 3).
- **Language tag**: a key `name:<tag>` where `<tag>` contains no `:`. **Base code**: the part of `<tag>` before the first `-` or `_`, compared case-insensitively (Section 3.1).
- **Marker**: a `…:x-translit` key (`name:<lang>:x-translit`; for Serbian `name:sr-Latn:x-translit`), the only kind of key the tool writes. It means "this language is already filled". It is never a candidate or a source, and its language is never redone.
- **Target**: a language the tool may fill: one of the 52, and in `--target-langs` when that flag is given.
- **Primary source**: Section 3.2's result. **Whole-feature skip**: Section 3.2 finds no primary source.
- **Region**: defined in Section 3.
- **Fill**: a value written through `transliterate()`. Its source text is queued in a `(fromLanguage, toLanguage)` bucket and transliterated when the bucket flushes.
- **Direct write**: a value written without `transliterate()` (Serbian values, copy-backs). It is queued on the direct-write queue (Section 3.3).
- **Guarded write**: skips any row that already has the key. Every write the tool makes is guarded: it never replaces a value.

## Sections

- [1. Overview](01-overview.md)
- [2. OpenStreetMap Tag Conventions Used](02-osm-tag-conventions.md)
- [3. Algorithm](03-algorithm.md)
- [3.1 Resolving language variants (script and region subtags)](03.1-language-variants.md)
- [3.2 Stage 1 — Determine the source language and text together](03.2-source-language.md)
- [3.3 Stage 2 — Fill missing languages](03.3-fill-missing-languages.md)
- [3.4 Serbian output (`name:sr-Latn:x-translit`)](03.4-serbian-output.md)
- [3.5 Per-script source selection](03.5-per-script-source.md)
- [4. Feature Scope](04-feature-scope.md)
- [5. CLI](05-cli.md)
- [6. Architecture & Tech Stack](06-architecture.md)
- [7. Module Breakdown](07-modules.md)
- [7.1 Interfaces between modules](07.1-interfaces.md)
- [8. Export](08-export.md)
- [9. Operations reference](09-operations.md)
- [10. Library API](10-library-api.md)
