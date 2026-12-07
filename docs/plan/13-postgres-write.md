# Task 13. `adapter/postgres` — write side (Sections 3, 3.3)

Spec: [3 Algorithm](../spec/03-algorithm.md), [3.3 Fill missing languages](../spec/03.3-fill-missing-languages.md), [3.4 Serbian output](../spec/03.4-serbian-output.md), [5 CLI](../spec/05-cli.md), [7.1 Interfaces](../spec/07.1-interfaces.md)

- [ ] `write(batch)` (Section 7.1), the batched write of Section 3.3 (on the `jsonb` column from Task 9):
  - In: `{ key, guarded, entries: [{ osmType, osmId, value }] }`. Out: the number of rows the statement actually changed, read from the statement's result row count, not from the batch size.
  - One statement, one tag key: `$3` is the batch's single key.
  - Cast the type array to `char(1)[]`, matching the `osm_type` column, not `text[]` (Section 3.3).
  - Every write is guarded (the `NOT (f.tags ? $3::text)` clause), except the plain `name:sr` write of Section 3.4 step 3: `guarded: false` uses the same statement with that clause removed.
  - Throw if a batch lists the same feature twice, writing nothing (Section 3.3).
  - If the database rejects the statement, rethrow its error with the tag key and the number of entries put in front (Section 3, "What the error says").
  - No `--prefixed` logic here: the function writes exactly the key it is given (Task 6 decides every key).
  - Writes go to the `osm2pgsql` database from Task 10, never to the Nominatim instance.
- [ ] Define `osm_transliterator_checkpoint` (Section 3) with exactly this statement. It is the table's one and only definition, deliberately not part of `test/setup.sql` (Task 9), so that tests can start from a database without it:

```sql
CREATE TABLE IF NOT EXISTS osm_transliterator_checkpoint (
    id         smallint    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    osm_type   char(1)     NOT NULL,
    osm_id     bigint      NOT NULL,
    flags      jsonb       NOT NULL,
    inputs     jsonb,
    counts     jsonb,
    updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE osm_transliterator_checkpoint
  ADD COLUMN IF NOT EXISTS inputs jsonb,
  ADD COLUMN IF NOT EXISTS counts jsonb;
```

- The `id` column makes the database itself enforce "one row only".
- Provide functions to: create the table if missing (this statement; its `ALTER TABLE` adds `inputs` and `counts` to a table made before those columns existed, and is sent only when one of them is missing); read the current row (`osmId` as a number, as in Task 12); overwrite it with a new position and the current run's flags, inputs and counts (Section 3, "Checkpointing"); delete it.
- Overwrite with `INSERT … ON CONFLICT (id) DO UPDATE`, setting `updated_at = now()`, so the old row is replaced: never merged, never duplicated.
- `flags` is a JSON object `{ includePoi, prefixed, targetLangs }` in canonical form. `targetLangs` is the normalized, sorted list (Task 14), or `null` when the flag wasn't given or named all 52 languages (both mean "all 52", Section 5). Compare parsed values, not text.
- Don't store `--batch-size` or `--concurrency` (Section 3).
- [ ] Integration tests (a test that needs the checkpoint table calls the create function first; `test/setup.sql` doesn't make it):
  - [ ] Write a batch keyed `name:<lang>`, read the row back: that key is set correctly and nothing else on the row changed.
  - [ ] The same with key `name:<lang>:x-translit`: exactly that key is set (the function writes the key it is given).
  - [ ] The returned number is the number of rows changed: a guarded batch in which one row already has the key returns one less than the batch size.
  - [ ] A guarded write for a key that already exists with a blank value changes no row (the guard only asks whether the key exists; Section 3).
  - [ ] A batch listing the same feature twice is rejected with an error, and nothing is written.
  - [ ] In a throwaway database of its own, fill `features` with about 10,000 rows (`INSERT … SELECT … FROM generate_series(1, 10000)`), run `ANALYZE features`, leave the planner settings alone, and run `EXPLAIN (FORMAT JSON)` on the write statement for a batch of a few entries, with its parameters sent exactly as `write` sends them. The scan of `features` must be an Index Scan whose `Index Cond` names both `osm_type` and `osm_id`. With `text[]`, `osm_type` is missing from the `Index Cond`: the plan can be a Seq Scan, or, from PostgreSQL 18 on (btree skip scan), an Index Scan whose `Index Cond` names `osm_id` alone and that checks `osm_type` in a Filter. Assert on the `Index Cond`, not on the node type. Don't test on a tiny table with `SET enable_seqscan = off`: such a test passes whatever the cast is.
  - [ ] A guarded batch where one target row already has the key → that row is untouched, and the rest of the batch still succeeds.
  - [ ] An unguarded batch where the target row already has the key → the existing value is replaced (the opposite of the test above). Once more with an existing value that is blank: replaced too (Section 3).
  - [ ] A write the database rejects (e.g. a value containing a NUL character, which PostgreSQL doesn't accept in text) → an error that starts with the tag key and the number of entries; nothing from the batch is written.
  - [ ] Write a checkpoint row and read it back: position, flags, inputs and counts round-trip correctly (`osmId` comes back as a number).
  - [ ] A table made by the statement without `inputs` and `counts`, holding a row: the create function adds both columns, and the row reads back with both null. A table that has `inputs` only gets `counts`.
  - [ ] Overwrite an existing checkpoint row: the old position and flags are fully replaced, not merged, and the table still holds exactly one row.
  - [ ] Delete the checkpoint row: a later read finds nothing.
  - [ ] On a database without the table (run `DROP TABLE IF EXISTS osm_transliterator_checkpoint` first, in case an earlier test made it), the create function can be called twice without error, and the table then has exactly the statement's columns: names, types and nullability, as `information_schema.columns` reports them.
  - [ ] The database itself refuses a second row: inserting a row with `id = 2` fails.
