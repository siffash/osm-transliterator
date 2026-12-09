# osm-transliterator — Plan

Build order for the spec in `docs/spec/`. Each task is in its own file in this folder. Do the tasks in order; later tasks depend on earlier ones.

- "Section N" means the spec's Section N, in `docs/spec/` (one file per section).
- Each task opens with a **Spec:** line linking every spec section it cites. Before starting a task, read those files and `docs/spec/README.md` (Terms).
- Each task names what to build and the tests to write before moving on. Run `npm run type-check` and `npx vitest run` at the end of every task (Task 1 sets them up); a task's `*.integration.test.ts` tests run through `npm run test:integration` instead (Task 1).
- Library results quoted here were observed with the latest versions of `transliterate-any-to-any` and `@baxvis/serbian-transliteration`.

## Phase 0 — Setup & Validation

- [Task 1. Project scaffolding (Sections 6, 7)](01-project-scaffolding.md)
- [Task 2. Gather real fixture data (Sections 3.1, 3.2)](02-fixture-data.md)

## Phase 1 — Core Library (no database)

- [Task 3. `core/normalize` and `core/name-variants` (Sections 3.1, 3.4, 6)](03-normalize-and-name-variants.md)
- [Task 4. `core/boundary-index` (Section 3.2 Tier 1; Section 7)](04-boundary-index.md)
- [Task 5. `core/country-languages` and `core/language-resolver` (Section 3.2)](05-country-languages-and-language-resolver.md)
- [Task 6. `core/gap-analyzer` (Sections 3.2–3.5)](06-gap-analyzer.md)
- [Task 7. `core/transliteration-engine` (Sections 3.3, 7.1)](07-transliteration-engine.md)
- [Task 8. Wire the core pipeline together (Sections 6, 7.1)](08-core-pipeline.md)

## Phase 2 — PostgreSQL Adapter, CLI, and End-to-End

- [Task 9. Write the `osm2pgsql` import config (Sections 6, 3.3)](09-osm2pgsql-import-config.md)
- [Task 10. Set up a real local database](10-local-database.md)
- [Task 11. `adapter/boundaries` (Section 7.1)](11-boundary-locator.md)
- [Task 12. `adapter/postgres` — read side (Sections 3, 4, 7)](12-postgres-read.md)
- [Task 13. `adapter/postgres` — write side (Sections 3, 3.3)](13-postgres-write.md)
- [Task 14. `cli` (`src/main.ts` and `src/cli.ts`) — flags (Section 5)](14-cli-flags.md)
- [Task 15. `cli` (`src/main.ts`) — orchestration, including saving and resuming progress (Sections 3, 5, 7)](15-cli-orchestration.md)
- [Task 16. End-to-end validation](16-end-to-end-validation.md)

## Phase 3 — Scale & Polish

- [Task 17. Concurrency (Sections 3.3, 7)](17-concurrency.md)
- [Task 18. Package build](18-package-build.md)
- [Task 19. Export (Sections 5, 7, 8)](19-export.md)
