# Contributing to osm-transliterator

Thank you for helping to improve the tool. Contributions of every size are welcome.

## Reporting a bug

Open an [issue](https://github.com/siffash/osm-transliterator/issues) and include:

- the command and flags you ran, or the library call;
- for a wrong or missing name: the OSM feature (type and id, for example `way/123456`), its name tags, the `name:<lang>:x-translit` key you got and what you expected;
- the summary lines or the error message;
- the output of `osm-transliterator --version` and the versions of Node.js, PostgreSQL, PostGIS and osm2pgsql.

A name that is spelled wrongly but has the right source and target language comes from [transliterate-any-to-any](https://github.com/siffash/transliterate-any-to-any): please report it [there](https://github.com/siffash/transliterate-any-to-any/issues). Report here which features get names, which languages they get and which source name is used.

## Asking for help

Use [GitHub Discussions](https://github.com/siffash/osm-transliterator/discussions) for questions about setup, usage or integration.

## Contributing code

1. Fork the repository and create a branch from `main`.
2. Install dependencies with `npm ci` (Node.js 22.18 or later, npm 11 or later).
3. Make your change. Read the [specification](https://github.com/siffash/osm-transliterator/blob/main/docs/spec/README.md) first: the rules for which names are written are defined there, and a change to them needs a change to the spec.
4. Add a test next to the changed module (`src/**/*.test.ts`, or `*.integration.test.ts` for code that needs the database); tests of the shared fixtures and the schema are in `test/`.
5. Run the same checks as the continuous integration:

   ```sh
   npm run format:check
   npm run lint
   npm run type-check
   npm run test:run
   npm run build
   ```

   The integration tests (`npm run test:integration`) need a PostgreSQL server with PostGIS and a superuser login, both set through the standard `PG*` environment variables (the tests create databases and enable PostGIS in them), plus `osm2pgsql` and `osmium-tool`. They create and drop their own throwaway databases.

6. Open a pull request that explains the change.

## Code of conduct

Everyone taking part in this project is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
