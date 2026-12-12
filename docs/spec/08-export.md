# 8. Export

The names a run writes stay in `features`, a table no other tool knows. `osm-transliterator export` writes them into a copy of the `.osm.pbf` file that `features` was imported from, which tile builders and renderers take as input. It only reads the database.

**Command** (Section 5 introduces it):

| Flag                           | Purpose                                                                         | Default  |
| ------------------------------ | ------------------------------------------------------------------------------- | -------- |
| `--db-url <connection-string>` | PostgreSQL connection string, best without the password (Section 5, `--db-url`) | required |
| `--input <file>`               | The file `osm2pgsql` imported into `features`, in any format `osmium` reads     | required |
| `--output <file>`              | The file to write, always PBF; the name must end in `.pbf` (any case)           | required |
| `--help`                       | Print the export's usage and exit immediately, before any flag validation       | —        |

- `export` is recognized only as the first argument. Everything after it is parsed with the rules of Section 5 (`util.parseArgs`, strict, no positionals, no repeated flag, `--help` found anywhere before `--`), against these flags only.
- Flag errors, a missing `--input` file (or one that is not a file), an existing `--output` (anything at that path, a link included), a missing folder for it, and an existing `<output>.tmp` are usage errors (exit code 2), found before the database is touched.

**What the output holds.** The input, object for object, in the input's order, with every field (ID, version, timestamp, changeset, user, coordinates, way nodes, relation members) unchanged. Only the tags of the features below change:

- Every marker of the feature's row in `features` (`name:<lang>:x-translit` with `<lang>` one of the 52 except `sr`, and `name:sr-Latn:x-translit`) that the object in the file lacks is added. The added keys come after the object's own tags, sorted by key.
- For each marker among the object's resulting tags, the plain key (`name:<lang>`, and `name:sr-Latn`) is added with the marker's value when the object has no such key. The marker stays. A marker the file already had counts too. An existing plain key, human or not, is never replaced.
- Every other object keeps its tags exactly, in their order and with their values.
- The header keeps the input's bounding box and its replication timestamp, sequence number and base URL, and says the file is sorted by type and ID.
- When ways carry coordinates on their node references, the output preserves those coordinates and declares the PBF `LocationsOnWays` extension. This also works for extracts that omit the corresponding node objects. If a reference is missing its coordinates in this mode, export stops and identifies the way.

**The features compared.** Every row of `features` that has at least one `name:*` key: a row without one has no marker, so a run wrote nothing to it. For each, the object of the same type and ID in the file must:

- exist (else: `<type><id> is in features but not in the input file.`);
- have only keys that the row has too, each with the row's value: a run never replaces a value;
- lack no key of the row other than a marker: a run writes nothing else.

Anything else is a mismatch: `<type><id> differs between the input file and features: <reason>.`, the reason naming the key and both values. Each of these messages continues with advice to export from the file `osm2pgsql` imported, after the run, and to re-import and run again if `features` was changed by something else; the refusals of setup check 5, which only a wrong file can cause, give the first part of that advice alone. The export stops at the first mismatch.

**Setup checks**, all before the output is complete:

1. The `--input` file is not a history file (`osmium fileinfo` reports `with_history`).
2. **The run lock, shared.** The export takes the run's advisory lock (Section 3, setup check 1) with `pg_try_advisory_lock_shared`, on a connection of its own named `osm-transliterator export`, with the session timeouts of that check turned off. When a run holds the lock, the export stops at once, naming the holder's backend pid; a run stops in the same way while any export holds it. Exports do not block each other.
3. **One snapshot.** Every read of the database is made in one `REPEATABLE READ, READ ONLY` transaction on a second connection of its own (also named `osm-transliterator export`): the import info (`features`, `osm2pgsql_properties` and its `current_timestamp`, read and checked as in Section 3, setup check 2), the checkpoint, and the rows. The rows are read through a cursor (`DECLARE … NO SCROLL CURSOR`, `FETCH FORWARD 1000`), one per type, nodes, then ways, then relations, each ordered by `osm_id`: the order of a sorted `.osm.pbf` file, not the run's order.
4. **No unfinished run.** A checkpoint row means a run has stopped before its end, so `features` holds only part of the names: the export stops, telling to finish the run first.
5. **The same file.** While copying: the file must be sorted by type, then ID (each object after the one before it); otherwise it stops (`The input file is not sorted by type and ID (<this> comes after <that>), so osm2pgsql cannot have imported it.`). After copying: the newest object timestamp in the file must equal `current_timestamp` (both normalized as in Section 3, setup check 2), which `osm2pgsql` takes from the same objects; a file without timestamps fails this check.

Checks 1 to 5 fail with exit code 1; a lost or refused database connection gives 3 (Section 5's rules), with `This looks temporary: rerun the same command later. No output file was written.` on a second line.

**How the copy is made.** `osmium` (osmium-tool, on `PATH`) reads and writes the files; the tool does no PBF data encoding of its own.

- Reader: `osmium cat --no-progress -f opl -o - -- <input>`, which prints one object per line in OPL.
- Merge (`adapter/opl`): reads the lines, keeps the newest timestamp, checks the order, and walks the cursor's rows alongside: a row before the current line is missing from the file; a row at the current line is compared and merged. A changed line keeps every field but the tag field (`T…`), which is rebuilt. It starts reading the reader's output before it waits for the first row: Node discards a child process's unread output once the child exits.
- OPL escaping, as `osmium` writes it: every character outside `U+0021–U+0024`, `U+0026–U+002B`, `U+002D–U+003C`, `U+003E–U+003F`, `U+0041–U+007E`, `U+00A1–U+00AC` and `U+00AE–U+05FF` is written as `%<hex>%`, lower-case hex, at least 2 digits up to `U+00FF`, 4 up to `U+FFFF`, and as many as needed above. Decoding accepts any `%<hex>%`.
- Writer: `osmium cat --no-progress -F opl -f pbf -o - --output-header=sorting=Type_then_ID` plus `--output-header` for each of the three replication options the input has, reading the merged lines from stdin.
- For PBF input, `osmium fileinfo -j` reports `LocationsOnWays` among its optional features. For XML and OPL, export scans ways for embedded coordinates after it acquires the shared run lock and checks the import and checkpoint. The scan stops at the first embedded coordinate or the end of the file. When coordinates are present, the reader uses `-f opl,locations_on_ways` and the writer uses `-f pbf,locations_on_ways`.
- Header (`adapter/pbf-header`): OPL carries no bounding box and `osmium` has no option to set one, so the tool adds the input's first box (from `osmium fileinfo -j`) to the first block of the writer's output, the `OSMHeader` block: it inflates the block's data, appends a `HeaderBBox` field (left, right, top, bottom, in nanodegrees, zigzag-encoded), and writes the block back zlib-compressed. A header that already has a box is left as it is; other blocks pass through.
- Memory stays flat: no stage holds more than a chunk of the stream and a page of rows.

**No half-written file.** The output goes to `<output>.tmp`, created with `O_EXCL` and flushed before it is closed. After every check has passed, it is hard-linked to `<output>` (failing, with exit code 2, if something created `<output>` meanwhile) and unlinked. After any failure, or a stop, `<output>.tmp` is removed; nothing in the database is changed.

**Stopping.** `main` listens for SIGINT and SIGTERM as for a run (Section 7, `cli`): the first one prints `Got SIGINT: stopping the export without writing the output file. Press Ctrl+C again to stop at once.` (for SIGTERM, `Send SIGTERM again`), stops both `osmium` processes and the copy, removes `<output>.tmp`, prints `Stopped by SIGINT: no output file was written.` and exits with 128 plus the signal's number. A second signal ends the process at once and can leave `<output>.tmp` behind.

**Output.** stdout, once written:

```
Wrote <output>
Objects copied: <objects in the file>
Features with new names: <objects whose tags changed>
Name tags added: <markers added from features>
Plain name tags added: <plain keys added>
```

Export reports progress on stderr every 30 seconds from the database checks through publication of the output file. During the XML or OPL scan it prints `Progress: scanning ways for embedded coordinates`. During the copy it reports counts, for example `Progress: 10,468,105 objects copied (now at nodes), 4,948 of them with new names so far`. Errors also go to stderr.

**Error priority.** The copy runs four things at once (the two `osmium` processes and the two streams between them). The first failure stops all four; the error reported is a failed or missing `osmium`, if there is one, otherwise the first failure, so that a broken input file is reported as `osmium`'s own message rather than as a missing feature. A stop signal takes precedence over both.
