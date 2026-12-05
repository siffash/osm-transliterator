# Task 18. Package build

Spec: [3 Algorithm](../spec/03-algorithm.md), [3.3 Fill missing languages](../spec/03.3-fill-missing-languages.md), [4 Feature scope](../spec/04-feature-scope.md)

- [ ] `npm run typecheck` passes, and `npx tsdown` produces working ESM output with correct type declaration files (`dist/index.d.mts`).
- [ ] The built CLI file (`dist/cli.mjs`, the one `bin` points at) starts with `#!/usr/bin/env node` and is executable. tsdown keeps the line and marks the file executable by itself.
- [ ] Test the package the way a user gets it, not just from source: run `npm pack`, install the resulting tarball into an empty folder, and run its `osm-transliterator` command there with `--help`. This also checks the `bin`, `exports` and `files` entries of `package.json`.
- [ ] List the tarball's contents (e.g. `tar -tzf <the .tgz file>`): `package/import/features.lua` is there next to the `package/dist/` files (Task 1's `files` entry puts it there), and `package/dist/transliteration-worker.mjs` sits right next to `package/dist/cli.mjs`.
- [ ] The one full run (Task 16, Part 2). From the installed package, run the command against the whole Task 10 database with `--concurrency 2`.
  - Start from the pristine Task 10 database (Task 16 ran on a copy). Before starting, confirm that no checkpoint row exists (`SELECT count(*) FROM osm_transliterator_checkpoint;` returns 0, or the table doesn't exist). If the database was ever written to, re-import it (Task 10) instead of only deleting the row.
  - Nothing else may write to `features` while the run goes (Section 3, "Exclusive write access"). Nominatim's data and the installed package stay unchanged until it finishes, resumes included (Section 3, "Frozen inputs").
  - Check the built worker early: once the checkpoint row has passed the feature you noted in Task 16, that feature must have the non-Latin-script tag you noted (e.g. `name:ka`). Only a transliteration fill writes such a tag, and at `--concurrency 2` that runs on the pool, so this proves that the built pool finds the built worker file (a moving checkpoint alone does not).
  - Watch stderr from the start: many transliteration-error lines for one pair from its first flush on mean the pair is broken. The run goes on regardless (Section 3, "Failures"); whether to stop it is your call, and Ctrl+C is safe.
  - Try to let the run go through in one piece. If you have to stop it, restart it with the same flags and it resumes from the saved position, but the final summary then covers only the work done since the last restart (Task 15).
    When it is done, check:
  - [ ] It finishes by itself with exit code 0 and prints the summary, and the checkpoint row is gone (`SELECT count(*) FROM osm_transliterator_checkpoint;` returns 0).
  - [ ] The summary looks sensible: look for anything surprising, such as a language with a total of 0, or a skip count that is very large compared with the number of features. Expected: totals for `az`, `lt`, `lv`, `sq` and `sr` well below those of other rarely tagged Latin-script languages (they get nothing from a Tier 3 guess, Section 3.3), and a `country` line if Task 12's check found no relation for `ca`. Each transliteration-error pair, with the texts its stderr lines name, is a library bug to report or fix.
  - [ ] Disputed-territory features, if your extract has any, are filled exactly like anything else; no special-casing should exist (Section 4).
  - [ ] Features with no geometry: check `SELECT count(*) FROM features WHERE geom IS NULL;`. If there are some, confirm that the run still completed and processed them without calling Nominatim for them (Section 3).
