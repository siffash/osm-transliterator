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

**Setup checks.** Names already written are never replaced (Section 3.3), so a run made with wrong inputs can only be undone by a fresh import of `features`. Before the first feature, `run` (Section 7, `cli`) therefore checks its inputs, in this order, and stops with an ordinary error (exit code 1, Section 5) when one fails:

1. **One run per database.** Right after connecting, it sets `idle_session_timeout`, `idle_in_transaction_session_timeout` and `transaction_timeout` to 0 for that session (with `set_config`, only those `pg_settings` lists, so an older server without one is fine): a server-wide value would otherwise end the session while it waits for Nominatim or holds `features` (step 4), and every rerun would stop the same way. It then takes a session-level PostgreSQL advisory lock (`pg_try_advisory_lock` with the tool's fixed key) on a connection of its own, the _lock connection_, held until the run ends. When another session holds it, the run stops at once, naming that session's backend pid. Before every checkpoint save and before the final delete, `run` makes a query on that connection, and it is one of the two connections that hold `features` (step 4); if the connection was lost, the lock may have passed to another run, so the run stops (a lost connection: exit code 3).
2. **Same extract.** `features` must exist, and so must `osm2pgsql_properties` with a `current_timestamp` row (osm2pgsql 1.9 and later write it: the time of the newest object in the imported file). Its value must equal `data_updated` from Nominatim's `/status` (Section 7.1). Both are compared as instants, so `Z` and `+00:00` are the same. Nominatim 5.3.3 takes that date from its own osm2pgsql import, so the two match when both were imported from the same file and Nominatim has not been updated since; otherwise the error shows both dates.
3. **Nominatim's import style.** `adapter/postgres` picks the administrative boundary relation with the lowest ID that has a `name`, a non-NULL `geom` and a non-blank `default_language` in `features`. `adapter/nominatim` asks `/lookup` for it, with `extratags=1`.
   - A result without a non-blank `default_language` → Nominatim was not imported with the `extratags` style (Section 6): stop.
   - No result for that relation → it cannot be told: one line on stderr through `warn`, and the run goes on.
   - No such relation in `features` → nothing to check (no region language can be found either way).

4. **No other writer to `features`.** Right after step 2 (which makes sure `features` exists), `adapter/postgres` looks in `pg_locks` for another session holding or awaiting a lock on `features` in a mode that writes (`RowExclusiveLock`, `ShareRowExclusiveLock`, `ExclusiveLock`, `AccessExclusiveLock`; autovacuum workers left out); if there is one, the run stops, naming each such session's pid, user, application, lock mode and query. Otherwise it opens a second connection of its own, with the session timeouts of step 1 turned off; both connections have the `application_name` `osm-transliterator run lock` and a `lock_timeout` of 5 minutes. The lock connection runs `BEGIN; LOCK TABLE features IN SHARE MODE`. From then on, until the run ends, one of the two, the _holder_, has `features` locked, and the other is the _standby_:
   - `SHARE` conflicts with every lock a write takes, so another session's write waits.
   - Every read of `features` (the page queries, `findCountryBoundary`, setup check 3's query) and every `write` (Section 7, `adapter/postgres`) runs on the holder, inside its transaction, one at a time. A transaction that already holds a lock conflicting with a waiting request goes ahead of it, so these reads never wait behind another session's waiting `DROP` or `TRUNCATE`. Through the pool, a page query would wait behind such a session, which itself waits for the run: the run would hang. The one exception is the count of the features in scope for the progress lines (Section 5, "Progress"): it runs on the pool, beside the run, because nothing waits for it; its `ACCESS SHARE` lock never conflicts with the holder's `SHARE`, and if it waits behind such a session it fails at the lock timeout and the run goes on without a total.
   - After a write's statement, the same `pg_locks` query looks for sessions waiting to write. If there is one, the write fails with the same message and the run stops (exit code 1); the statement is rolled back when the run releases its locks.
   - Otherwise the standby sends `BEGIN; LOCK TABLE features IN SHARE MODE`, which waits behind the holder's write. Once `pg_locks` shows that request, the holder sends a guard, a `DO` block that makes the same check inside the database and raises SQLSTATE `OT001` when it finds a waiting writer, followed by `COMMIT`. The commit hands `features` to the standby, and the two swap roles. A session that asks to write after the standby waits behind it, so `features` is never free while the run goes on, and that session is found at the next write. So each write is committed on its own, as without the lock, and what other sessions see is unchanged.
   - When the guard raises, the standby's request is cancelled (`pg_cancel_backend`), the holder's statement is rolled back, and the run stops with the same message (from a fresh look at `pg_locks`).
   - Once a write or a handover has failed, and after the locks are released, `adapter/postgres` refuses every further read or write of `features` (`features is no longer held by this run, …`), so nothing still queued can write without the lock. A failure that is not one of this step's own errors gets the tag key and the number of entries put in front of its message, like a failed statement.
   - When a `LOCK` waits longer than `lock_timeout` (`55P03`), the error names the sessions holding conflicting locks on `features` (those of `VACUUM` and `ANALYZE` included) and keeps the database error as its cause (exit code 3). The pool's connections get the same `lock_timeout`, so no lock wait of the run is unbounded.
   - Side effects: autovacuum, which never waits for a lock, skips `features` during the run; a manual `VACUUM` or `ANALYZE`, or an anti-wraparound autovacuum, waits, and can make the run wait in turn.

These checks and the checkpoint comparison below all happen before any write, so a run they stop has written nothing.

**Checkpointing.**

- Every `--batch-size` features, the tool does a _full flush_: every bucket (full or not) and the direct-write queue, including worker-thread transliterations still in flight and the writes of their results. It waits until every one of those writes has completed. Only then does it save the position (OSM type and ID of the last finished feature) to the one-row table `osm_transliterator_checkpoint`.
- The row also stores the flags that affect scope or output: `--include-poi`, `--target-langs` (normalized as in Section 5) and `--prefixed`. It does not store `--batch-size` or `--concurrency`: they don't change what gets written, so they may differ on resume.
- It also stores the run's **inputs**, as one JSON value: `dataDate` (setup check 2's date, as `YYYY-MM-DDTHH:MM:SSZ`), `featuresTable` (the OID of the `features` table, which a re-import or a restore from a backup changes) and `packages` (`name@version` of every installed package that can change the names written: this package, and its `dependencies`, recursively, except `pg`; sorted; Section 7, `adapter/installed-packages`).
- It also stores the run's **counts**, as one JSON value: `processed` (the in-scope features finished), and the summary's counts (Section 5): `totals` (per language), `skips` (`wholeFeature`, `validation`, `emptyResult`, `transliterationError`), `transliterationErrorsByPair` and `ignoredEntries`. They cover every feature up to the saved position, the work of the runs before a resume included, because a resume starts its counters from them. So the summary of a resumed run covers the whole run.
  - Known limit, accepted: names written after the last saved position by a run that then stopped without saving it (a crash, a failure, a kill, a second Ctrl+C) are not in the saved counts, and the resume that processes those features again usually doesn't count them either, since its guarded writes find the keys already there.
- Every run starts by reading the row (after the setup checks):
  - no row → start from the beginning;
  - a row whose flags and inputs match exactly → resume right after the saved position (`packages` is compared as a set);
  - a row whose flags differ → stop immediately (exit code 2), with an error telling the user to either rerun with the original flags or delete the `osm_transliterator_checkpoint` row;
  - a row whose flags match but whose inputs differ, or which has no inputs or no readable counts (saved by an earlier version) → stop immediately (exit code 1), with an error that names each change (`was …, now …`) and tells the user to either put the saved inputs back and rerun, or delete the row and run again on a fresh import of `features`.
    No flag controls any of this.
- Until the first checkpoint is saved there is no row, although values may already be written (the direct-write queue flushes whenever it fills). A run stopped then leaves no row, so the next run starts from the beginning with whatever flags it is given. This is intended, and the same as deleting the row, which is always allowed: the flag check protects only resuming.
- Before each checkpoint save, and before the final delete, `run` reads setup check 2's two dates and the `features` OID again. When Nominatim's date no longer equals `features`' date, or either differs from the start, the run stops (exit code 1) and the row stays at its last saved position.
- When the feature list is exhausted, do one last full flush. Delete the row only after a clean, uninterrupted finish, that last flush included.
- **Stopping on a signal.** The first SIGINT (Ctrl+C) or SIGTERM asks the run to stop; `main` says so on stderr at once.
  - A Nominatim call of the current feature that is still waiting for a reply, or for a retry, ends at once, and that feature is dropped: it is processed again by the resume. Otherwise the current feature is finished.
  - Then the run does what it does at a checkpoint: one full flush, the checks before a save, and the save of the position of the last finished feature, with the counts. When no feature was finished since the last save, nothing is saved and the row stays as it is.
  - Nothing else is cut short: the setup checks, a flush, a write and the checks before a save run to their end, so the stop can take as long as they do.
  - `main` then prints the summary, which says at the top that the run stopped before the end, and exits with 128 plus the signal's number: 130 for SIGINT, 143 for SIGTERM (Section 5).
  - A stop that comes once the last feature is finished changes nothing: the run finishes and deletes the row.
  - A second signal ends the process at once (Node's default handling, which `main` gives back after the first), keeping the position saved last. So does a kill with SIGKILL, or a crash.
- `adapter/postgres` owns the table's SQL (create, read, write, delete); `cli` decides when to call it.
- **Exclusive write access.** For the whole run the tool must be the only writer to `features` and the only run against the database. Setup checks 1 and 4 enforce both. The flush and checkpoint rules above, and Section 3.4 step 3's unguarded `name:sr` overwrite, are correct only under this assumption. Between a stopped run and its resume nothing is held: writes by others then are allowed, and the resume reads `features` as it finds it.
- **Frozen inputs.** A run and every resume of it must see the same inputs: the same `features` import, the same Nominatim data (no re-import from another file, no replication updates until the run has finished), and the same installed packages. The stored inputs and the checks above detect a change; a re-import of Nominatim from the very same file changes nothing they see, and needs no detection. Guarded writes never replace what an earlier run wrote, so to regenerate under changed inputs, start again from a fresh import of `features` (deleting the row).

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
