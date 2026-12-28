## Your pass: final check and morning handover (read only)

Read `changes.diff`, `checks.txt`, `checks-before.txt`, `3-verify.md` and, if present, `4-fix.md` in the run folder. Confirm against the source that each fix is real and broke nothing else.

Write the handover for Mike, in UK English, short and plain:
1. Ready for review, or not, and why.
2. What changed, by file.
3. Anything unresolved, unverified or not run.
4. The steps in order, with exact file names: what to review; what Obs AQI DB results to capture before cut-over for comparison (give read-only SQL); apply the migration to TEST IngestDB, if there is one; confirm the IngestDB variable and secret by name; commit and push. The WHO workflow runs from `main`, so publishing makes the change live for the next run.
5. TEST acceptance and rollback, from the operations contract.
6. Suggested commit messages, the system docs that need consolidating after acceptance, and a short note for the ProjMem tracker.
