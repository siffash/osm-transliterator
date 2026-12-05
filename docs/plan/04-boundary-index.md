# Task 4. `core/boundary-index` (Section 3.2 Tier 1; Section 7)

Spec: [3.2 Source language](../spec/03.2-source-language.md), [7 Modules](../spec/07-modules.md), [7.1 Interfaces](../spec/07.1-interfaces.md)

- [ ] A pure function over the chain (Section 7.1, built by Task 11's adapter) that returns the first non-blank `defaultLanguage` as the raw value: no caching, and no splitting, trimming, lower-casing or stripping (Tasks 5 and 6 do that).
- [ ] Unit tests:
  - [ ] Quebec in Canada (province `fr`, country `en`) → `fr`.
  - [ ] No boundary in the chain has `defaultLanguage` → nothing.
  - [ ] An empty chain → nothing.
  - [ ] A list with a suffix (`sr-Cyrl;en`) → returned exactly as written: not split, not stripped.
  - [ ] A blank `defaultLanguage` on the nearest boundary is skipped and the walk goes on (a later `fr` → `fr`). All blank → nothing.
