## Your pass: design (read only)

Produce the implementation design that the next pass will follow exactly.

1. Trace every Obs AQI DB use by Prune Daily: worker, shared code, workflows (including `uk_aq_jsongen_prune_first_operation_preflight.yml`), `config/uk_aq_github_env_targets.csv` and the tests. Say for each whether it goes, stays or changes.
2. Write down every path that can end in an IngestDB deletion, before and after. For each safeguard now applied on any of them, name where it lives afterwards. A safeguard that would be lost is a reason to STOP.
3. Settle, with exact rules:
   - the timestamp safety check: its function, where it is called, what a failure blocks and how it is reported;
   - the single late-arrival route, which keeps every non-copy safeguard of both old routes, and its 14-day limit, cursor advancement and progress storage;
   - what happens to worker budget stages, run summaries, health records, warnings and exit status once Phase A and comparison fields are gone, and who reads any field you remove (search the whole of `TEST-uk-aq-ops`, the schema functions and `TEST-uk-aq.github.io`);
   - which settings stop being read, and how missing Obs AQI DB health settings still fail visibly.
4. List every test that will fail or become meaningless, and what it should assert instead. Include tests of both the changed and the preserved branches, as the Prune `AGENTS.md` requires. Do not add a broad new suite.
5. List every MUST in the contract and say which step satisfies it.

Make the smallest change that meets the contract. Do not refactor beyond it. You cannot delete files: list any that become dead under DELETE BY HAND, and if a test file would fail, rewrite it instead.

Where the contract leaves a choice open, take the safer option and record it. Use STOP only if the contract cannot be met as written.

Give the steps in order, by file and function, then the risks and the choices you made.

End your report with these two blocks, as plain text with no formatting:

FILES:
TEST-uk-aq-ops/path/to/file
END FILES
VERDICT: PROCEED

Use `VERDICT: STOP` instead if work must not start. The FILES block is the complete list of files that may be edited or created: the next pass cannot write to anything else. List one path per line, including new files by their final names, and tests that need changing. Only files in TEST-uk-aq-ops.
