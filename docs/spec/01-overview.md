# 1. Overview

A CLI and a library (TypeScript, Node.js) that fills in missing names on OpenStreetMap features, for every supported language, by transliterating from a name the feature already has. It writes them under `name:<lang>:x-translit` (`name:sr-Latn:x-translit` for Serbian), never under the plain `name:<lang>`, so they stay apart from human ones and never replace one (Section 2). The `export` command copies them into the `.osm.pbf` file, and there also under the plain key where the object has none (Section 8).

- **Reads and writes** one PostgreSQL database imported with `osm2pgsql` (table `features`, Section 6). This is the user's local copy; the tool never modifies osm.org.
- **Reads only** a separately self-hosted Nominatim (imported with the `extratags` style, Section 6), and only to resolve administrative-boundary hierarchies. It never writes to Nominatim's tables.
- **Exports** the names, with its `export` command, into a copy of the `.osm.pbf` file that `features` was imported from, for tile builders and renderers (Section 8). The export only reads the database.

**Transliteration library**: [`transliterate-any-to-any`](https://github.com/siffash/transliterate-any-to-any) (52 languages), latest version. The API used:

- `transliterate(text: string | string[], { from?: string, to: string, spelling?: 'orthographic' | 'established' }): Promise<string | string[]>`. Codes are BCP-47. An array input returns an array of the same length and order. The tool ALWAYS passes `from` and `spelling: 'established'`; it never relies on the library guessing the source (Section 3.2, Tiers 3 and 5, say why). The function throws when `from === to`, and when the text fails `validateLanguage(from, text)`.
  - What `established` does (Sections 3.3–3.5 rely on it): most Latin-script targets keep a Latin-script name unchanged, and use the established romanization for some scripts. Exactly five Latin-script targets, `az`, `lt`, `lv`, `sq` and `sr`, still re-spell a Latin-script name by its pronunciation in the source language, so for them a wrong source language gives a wrong value. The option has no effect on non-Latin-script targets.
- `validateLanguage(langCode: string, text: string): boolean`: whether `text`'s script fits `langCode`. Never throws when `langCode` is one of the 52. Any other code may throw; the tool never passes one.
- `detectLanguage(text: string): string | undefined`: guesses the language from the letters alone. Where several languages share the letters, it picks the most common one (e.g. `en` over every other Latin-script language), so for Latin-script text it is a weak guess. Returns `undefined` for no letters, or for letters no supported language uses. **Throws** when the text mixes letters of different languages. Used only by Tiers 3 and 5.
- `languages`: an object keyed by language code. `languages[code].script` is the script (`'Latn'` for Latin). Two languages share a script if and only if their `script` values are equal. Used by Section 3.5. Its keys are the reference set for the Tier 4 list test (plan Task 5).
- `spellingAffects({ from, to })`: used only by the test that checks that exactly these five re-spell (plan Task 8).
