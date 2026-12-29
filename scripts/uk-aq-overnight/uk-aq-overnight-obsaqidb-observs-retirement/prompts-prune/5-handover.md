## Your pass: final check and handover (read only)

Read `changes.diff`, `checks.txt`, `checks-before.txt`, `3-verify.md` and, if present, `4-fix.md` in the run folder. Confirm against the source that each fix is real and broke nothing else. Check again, yourself, every path to the delete SQL.

Write the handover for Mike, in UK English, short and plain, without em dashes:
1. Ready to push, or not, and why. Not ready if any test fails that passed before.
2. What changed, by file, and any files to delete by hand.
3. Anything unresolved, unverified or not run.
4. The steps in order: what to review; commit and push; then run Prune Daily on TEST. The workflow runs from `main`, so pushing makes the change live for the next run.
5. What to check in that run, and rollback, from the contract.
6. A suggested commit message and a short note for the ProjMem tracker.
