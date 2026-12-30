# Tip calculation harness

This folder is **not** loaded by `Trinkgeld.html`, `hub.html`, or GitHub Pages.

It runs the live calculation path (`calculateAndSaveTips`) in jsdom against a local fixture and compares:

1. Old code (`main` @ `4254e73`) vs new code, with the fixture's stored `tipProcedurePeriods` unchanged.
2. Old-code output vs stored `dailyCalculations`.
3. New code with the Apostelnstraße pool period from `2026-12-01` vs the old percentage rule.

The fixture is **not** committed. Point the harness at the unzipped files:

```bash
cd dev/tests
npm install
node compare-tip-calculations.js --fixture /path/to/fixture --old-ref 4254e73
```

`--fixture` must contain `app_state_sanitized.json` and `work_entries_sanitized.json`.
