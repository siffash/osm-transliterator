# 3. Algorithm

Applies to every in-scope feature (Section 4). Features are processed one at a time, in one fixed order: by `osm_type`, then `osm_id`. The type is a single letter, so the order is `N` < `R` < `W`.

**Normalized on reading.** Every `name` and `name:<tag>` value (`:x-translit` keys included) is passed through `normalizeText` (NFC + trim, Section 6) as it is read, before anything else looks at it: the blank test, `validateLanguage`, the script tests of Section 3.4, `detectLanguage` and comparisons. Do this even though the library's own checks don't need it: the tool's script tests and comparisons need one form, and it writes the values it checked. A Serbian conversion (`toLatin`'s output) is not read from a tag, so `findSerbianVariant` normalizes it before checking it (Section 3.4).

**Blank values (reading rule).** A blank `name` or `name:<tag>` counts as absent: it is never a candidate, never a source, and never makes a language present. A blank `default_language` counts as not set, so Tier 1's walk carries on to the next boundary up. This rule is about reading only:

- A guarded write only checks whether the key exists, so for a language whose tag is blank, the tool computes a fill that then changes no row. Accepted; do not special-case it.
- The one unguarded write, plain `name:sr` (Section 3.4 step 3), does replace a blank `name:sr`.

**Wrong-script values (accepted; do not fix).** A language tag whose value fails `validateLanguage` (e.g. a pinyin `name:zh`) does not make its language present (Section 3.1), so that language is handled as missing: it gets a fill or a copy-back like any other. When the failing value is under the very key that write uses (plain `name:<lang>`, without `--prefixed`), the guard skips the row: the mapper's value stays, nothing is counted for the language, and the tool computes a value that changes no row, as for a blank tag. Do not special-case it, and do not make these writes unguarded. The only write that replaces an existing value is Section 3.4 step 3's plain `name:sr`, under that step's own rules. Under a suffixed key (e.g. `name:zh-Hans`), or with `--prefixed` (key `name:<lang>:x-translit`; for `sr`, `name:sr-Latn:x-translit`), the key written is not the one the feature has, so the value is written. Such a value is never a source for Tiers 1–4; when they all find nothing, Tier 5 may still take it as a guessed source (Section 3.2).

**Region.** The boundary that supplies the `default_language` Tier 1 uses:

- the feature itself, when it is `boundary=administrative` and has a non-blank `default_language`;
- otherwise the nearest boundary in the feature's ancestor chain that has a non-blank `default_language`. `adapter/nominatim` builds and caches the chain (Section 7.1; its country item comes from `features`, step 5); `core/boundary-index` walks it.

Known limit, accepted (do not try to prevent it): the chain comes from a single point, so for a large feature it can contain boundaries smaller than the feature, and Tier 1 may use one of their `default_language` values.

Known limit, accepted (do not try to prevent it): the chain holds only the boundaries Nominatim selected for the address (Section 7.1 steps 2–3). Nominatim's default address-level settings give some administrative levels address rank 0, which leaves them out of every address hierarchy, so a `default_language` on such a boundary applies only to the boundary itself (its own tag, above). The PostGIS design of plan Task 11's fallback would fix this; it is deliberately not used.

**Checkpointing.**

- Every `--batch-size` features, the tool does a _full flush_: every bucket (full or not) and the direct-write queue, including worker-thread transliterations still in flight and the writes of their results. It waits until every one of those writes has completed. Only then does it save the position (OSM type and ID of the last finished feature) to the one-row table `osm_transliterator_checkpoint`.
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

**Failures.** These stop the whole run, with no skipping:

- a Nominatim error or timeout (Section 7.1). A request that failed in a way that may pass (no connection, a timeout, HTTP 429 or 5xx) is retried first, for about five minutes; only then does it stop the run (Section 7.1, "Retries");
- a failed database write;
- a failed worker pool: a worker that crashes, exits or cannot be started (Section 7, `adapter/transliteration-pool`);
- any other error, such as a lost connection, or an error thrown by `planFeature`.

Restarting is cheap, thanks to the checkpoint; skipping would move the checkpoint past features that were never properly handled. The exit code tells a failure that a later rerun may get past (Nominatim or the database could not be reached) from one that needs a fix first (Section 5). A failure that one record causes comes back at the same feature on every restart, so the error must make it easy to find:

**What the error says.**

- An error from the Nominatim call or from `planFeature`, while one feature is being handled: `cli` puts that feature's type letter and ID in front of the message (e.g. `W123456: …`).
- A failed database write: the error names the tag key and the number of entries in the batch (`adapter/postgres`, Section 7).
- A failed worker pool: the error says that a worker failed, not a text, and carries what Node reported: the worker's error (e.g. a worker file that could not be found) or its exit code (`adapter/transliteration-pool`, Section 7).
- Any other error (a lost connection, say): its own message, unchanged.

In every case the checkpoint stays as the last successful flush left it.

**A failing `transliterate()` call never stops the run**, unless the worker pool behind it has failed (above). When a call throws, or returns the wrong number of results, the flush retries its batch one text at a time, writes the result of every text that works on its own, and skips each text whose own call fails (Section 3.3, "Flushing a bucket"). Each such skip is counted per language pair in the summary (Section 5) and reported on stderr as it happens (up to a limit per pair, Section 3.3). Why this differs from the failures above: the tool rules out the library's documented failures before every call (the text passes `validateLanguage(from, text)`, Section 3.3 step 3, and `from` is never `to`), so what is left is a library bug on a text or a whole pair. Stopping for it would stop every restart at the same place, while a skip costs one name in one language, which a later run with a fixed library fills in.

Known limit, accepted (do not add a threshold that stops the run): a language pair that fails for every text is skipped for every feature. It shows on stderr from its first flush; stopping the run is the operator's call.

**Killing the process** at any moment is as safe for the data as a failure. The checkpoint is saved only after the writes it covers are complete, and the write order of Section 3.3 protects the one overwrite. No signal handling is needed.

**Re-processing in default mode (accepted; do not fix).** Without `--prefixed`, a name the tool wrote looks human-made when the feature is processed again (after an interrupted run, or on any later run), so it can change which tier finds the source and which language it is in:

- Tier 1's attempt (a) may find a fill for the region's `L`.
- Tier 2 may find one matching tag where it found none, or several where it found one: with `established`, many Latin-script fills equal `name`.
- Tier 4 may find a fill that comes earlier in its list than the tag it used, or one where only Tier 5's guess was left.

A language that is still missing is then filled from that source, not from the one the first pass used. That happens to the rest of a feature that an interrupted run left half-written, to a language whose fill was skipped (a validation, empty-result or transliteration-error skip, Section 5), and to a language that a later run's `--target-langs` adds. For `az`, `lt`, `lv`, `sq` and `sr`, which re-spell a Latin-script name by the source language's pronunciation, a source in another language gives another value.

No source leaves a language behind, whichever tier found it: the first pass writes the source language's copy-back (Section 3.2) and fills every other target from it, the five included (Section 3.3). A finished run with no skips therefore leaves nothing for a later run with the same flags to change (plan Task 15 tests this).

With `--prefixed` none of this happens: markers are never sources.

**No location data.**

- A `/reverse` reply that reports no data (Section 7.1 step 1) is not a failure: the feature has no region from the chain and no country code, and the cascade goes on.
- A feature with no computable point (Section 7) is never sent to Nominatim. It is processed the same way, with `{ chain: [] }`.
- A `boundary=administrative` feature with its own `default_language` is still resolved through Tier 1's own-tag check and Section 3.4 step 2's own-tag check, and neither needs coordinates.
