# Task 1. Project scaffolding (Sections 6, 7)

Spec: [6 Architecture](../spec/06-architecture.md), [7 Modules](../spec/07-modules.md)

- [ ] `npm init`; in `package.json` set `"type": "module"`.
- [ ] `npm i -D typescript@npm:@typescript/typescript6 @typescript/native@npm:typescript@7 tsdown vitest @types/node @types/pg`; `npm i pg transliterate-any-to-any @baxvis/serbian-transliteration`. (TypeScript 6 for tsdown, 7 for `tsc`: Section 6.) Confirm `npx tsc --version` reports 7: TypeScript 6 also installs a `tsc` command.
- [ ] `tsconfig.json`:
  - a modern `target` (e.g. `ES2023`), `module: ESNext`, `moduleResolution: Bundler` (relative imports then need no file extension);
  - `strict: true`;
  - `types: ["node"]`;
  - `skipLibCheck: true` (some dependencies' own type files fail to check);
  - `noEmit: true`: tsdown builds, `tsc` only checks.
    Add the script `"typecheck": "tsc"`, the only type check (Section 6).
- [ ] `tsdown.config.ts`: named entries `entry: { index: 'src/index.ts', cli: 'src/cli.ts' }` (library and executable), ESM output, `dts: true`. Use names, not a list of files (Section 6, Build). tsdown builds `dist/index.mjs` and `dist/cli.mjs` plus shared chunks. If it names them differently, use its names wherever this plan says `dist/cli.mjs`, `dist/index.mjs` or `dist/transliteration-worker.mjs`. Task 17 adds the third entry, `'transliteration-worker': 'src/adapter/transliteration-worker.ts'`, once that file exists.
- [ ] `package.json`:
  - `"bin": { "osm-transliterator": "dist/cli.mjs" }`, the path `npx tsdown` really produces for `src/cli.ts`;
  - `"exports"` pointing at `dist/index.mjs`, with types `dist/index.d.mts`;
  - `"files": ["dist", "import"]`, so the package ships `dist/` (even if it is git-ignored) and `import/features.lua` (Task 9). Task 18 checks it.
- [ ] `vitest.config.ts` (defaults otherwise), with one convention from the start:
  - Tests that need a real service (PostgreSQL, `osm2pgsql`, Nominatim), or the built files in `dist/` (Task 15's two "(process)" tests, Task 17's pool tests), are named `*.integration.test.ts`.
  - They are excluded from the default `npx vitest run`, which stays fast and needs no database or build.
  - They run through their own script, which builds first, so they always run against fresh files: e.g. `"test:integration": "tsdown && vitest run <your options for selecting them>"`, or a `pretest:integration` script that runs `tsdown`.
  - They get their PostgreSQL connection from the standard `PG*` environment variables (Task 9) and the Nominatim base URL from `NOMINATIM_URL` (Task 11).
- [ ] Folder structure (Section 7):
  - `src/index.ts` (`planFeature`, Task 8, and the library exports);
  - `src/core/{name-variants,boundary-index,country-languages,language-resolver,gap-analyzer,transliteration-engine,normalize}.ts`;
  - `src/adapter/postgres.ts`, `src/adapter/nominatim.ts`;
  - `src/main.ts` (flag parsing, `run`, `main`, `formatSummary`; Tasks 14–15; this is what tests import);
  - `src/cli.ts` (the entry file: only the `#!` line, an import of `main` and a call to it; Task 14).
    The pool files `src/adapter/transliteration-pool.ts` and `src/adapter/transliteration-worker.ts` come later, in Task 17. Put each `*.test.ts` next to its source file.
- [ ] Confirm `npx tsdown`, `npm run typecheck` and `npx vitest run` all succeed on the empty scaffold before writing real code.
