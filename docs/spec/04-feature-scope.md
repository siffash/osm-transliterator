# 4. Feature Scope

**Named**: the feature has a `name` key, or any key that starts with `name:` (`name:etymology` included), or both. This is a plain test of which keys are present, whatever their values (blank too).

`key=*` below means "the key is present, with any value". In scope by default: named features with at least one of these:

- `place=*`
- `boundary=administrative` (this exact value; other `boundary` values don't qualify)
- `natural=*`
- `highway=*`
- `waterway=*`, and relations tagged `type=waterway` even without a `waterway` tag
- `historic=*`
- `leisure=*`
- `man_made=*`
- `aeroway=*`, `railway=*`

Only with `--include-poi`: `amenity=*`, `shop=*`, `tourism=*`, `office=*`, `craft=*`, `healthcare=*`. A feature that also matches a default class is in scope regardless of the flag.

The list is closed, not illustrative. The import config (plan Task 9) imports only `type=multipolygon`, `type=boundary` and `type=waterway` relations, so no other kind of relation is ever in scope. Disputed or contested territories get no special handling.
