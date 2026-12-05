# 2. OpenStreetMap Tag Conventions Used

| Tag | Meaning |
|---|---|
| `name` | The default name, conventionally in the locally dominant language. |
| `name:<lang>` | The name in language `<lang>` (BCP-47; may carry a script or region subtag, e.g. `name:sr-Cyrl`, `name:fr-CA`; see Section 3.1). Read as an existing name. Written by default. |
| `name:<lang>:x-translit` | Written instead of `name:<lang>` under `--prefixed`, so generated values stay apart from human ones. A marker. |
| `default_language` | Set on administrative-boundary relations: the language `name` is conventionally written in inside the region. Set on the largest region where it holds and overridden on sub-regions where it differs. It may be a `;`-separated list for a multilingual region, which does not say which language any one `name` is in (Section 3.2, "single-language region"). |
| `not:name[:lang]`, `old_name[:lang]` | Out of scope: never read, never written. |
