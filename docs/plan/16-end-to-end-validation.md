# Task 16. End-to-end validation

Spec: [3 Algorithm](../spec/03-algorithm.md), [3.3 Fill missing languages](../spec/03.3-fill-missing-languages.md)

A full run over the Task 10 database likely takes many hours (one sequential `/reverse` call per in-scope feature). So **Part 1** (below, now) is a partial run you stop yourself; **Part 2**, the one full run, is the last bullet of Task 18, when the code is final. Stopping is safe (Section 3, "Killing the process").

Part 1 — quick check on a partial run

- [ ] Do all of Part 1 on a **copy** of the Task 10 database, never on the original: Part 2 (Task 18) needs the original untouched, with no generated tags and no checkpoint row. Make the copy with `createdb -T <your-db-name> <your-db-name>_e2e` (no other session may be connected to `<your-db-name>` while it is copied), and use the copy's URL in every command and query below.
- [ ] Start the built CLI against the copy, `node dist/cli.mjs --db-url <url of the copy> --nominatim-url <url>`, with a small `--batch-size` (e.g. 100), and don't wait for it to finish. `SELECT * FROM osm_transliterator_checkpoint;` shows the saved position. Features are processed in a fixed order: nodes, then relations, then ways, by ID inside each group.
- [ ] Watch its stderr. Note the language pair and the text of each transliteration-error line (Section 3.3): each is a library bug to report or fix.
- [ ] Once the saved position has passed Montreal's features, confirm Montreal resolves through Quebec's `default_language=fr` and gets sensible fills (the `tags` of its rows in `features`): most Latin-script languages hold `Montréal` unchanged, while `az`, `lt`, `lv` and `sq` re-spell it from French, and the non-Latin-script ones transliterate it. Every value is under its marker (`name:<lang>:x-translit`). `sr` depends on Montreal's own `name:sr`: with a Cyrillic one (as in fixture `montreal`, `Монтреал`), `name:sr-Latn:x-translit` holds its conversion `Montreal` and `name:sr` keeps the original (Section 3.4 step 3); with a valid Latin one, nothing is written (step 1); with none, `name:sr-Latn:x-translit` is re-spelled from French (`Monreal`, step 4).
- [ ] Stop the run (Ctrl+C).
- [ ] The second-run check: already-filled languages are skipped, not overwritten.
  1. Save the tags of a handful of features at or before the saved position (Montreal's and a few others): `CREATE TABLE tags_before AS SELECT osm_type, osm_id, tags FROM features WHERE (osm_type, osm_id) IN (('N', <id>), ('R', <id>), …);`
  2. Delete the saved position, so the next run starts from the beginning instead of resuming: `DROP TABLE IF EXISTS osm_transliterator_checkpoint;` (Task 10).
  3. Start the CLI again. When its saved position has passed those features again, stop it.
  4. Run `SELECT b.osm_type, b.osm_id FROM tags_before b JOIN features f USING (osm_type, osm_id) WHERE NOT (f.tags @> b.tags);`. It must return no rows: everything that was there before is still there, with the same value. A new `:x-translit` tag may show up (a language the first pass skipped, Section 3, "Re-processing"); only a changed or lost value is a failure.
  5. Finish with `DROP TABLE tags_before;`.
- [ ] Before dropping the copy, note one fill for Task 18's worker check: a feature early in the order (before the first saved position) and a tag the run wrote on it for a non-Latin-script language other than the region's (e.g. `name:ka:x-translit`), which the original database doesn't have (check with the same query on `<your-db-name>`).
- [ ] Drop the copy: `dropdb <your-db-name>_e2e`.

Part 2 — the one full run

- [ ] Not now. Do it once, at the end of the build, as the last bullet of Task 18, with the installed package. The checks that need a complete run are listed there: it finishes by itself, the summary looks sensible, disputed-territory features, and features with no geometry.
