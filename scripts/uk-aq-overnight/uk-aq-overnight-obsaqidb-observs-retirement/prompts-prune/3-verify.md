## Your pass: independent verification (read only)

You did not write this code. Judge it against the contracts, not against the design or the implementer's report. Read `changes.diff` and `checks.txt` in the run folder, then the changed files in full, and `checks-before.txt` to tell new failures from old ones. Some tests may fail before any edit. The full outputs are in the matching `.tests` files: search them rather than reading them whole.

Try to show that each of these is wrong:
- no path in any mode still reads, fingerprints, writes or records receipts for Obs AQI DB observations;
- nothing can be deleted now that would have been kept before for any reason other than the Obs AQI DB copy: follow every path to the delete SQL;
- no eligibility relies on invented or assumed matches, and no partial connector-day can be planned;
- the timestamp check blocks the whole connector-day for malformed, misaligned, out-of-hour or future times, including across UTC midnight;
- late arrivals keep every gate, identity, one-use authority, exclusion and budget safeguard, never exceed 14 days, and never advance the cursor past an unprocessed day;
- dry run writes and deletes nothing;
- Phase B runs as before, and nothing Phase A used to do before it (admission, budget, failure handling) is still needed or has been lost;
- task health and the History Integrity readiness evidence are unchanged, and missing settings fail visibly;
- the workflows still work for every input;
- tests were not weakened, and every failing test in `checks.txt` is explained.

Then give a table of every MUST in the contract: met, not met or cannot tell, with file and line.

For each finding give an ID, severity, file and line, the exact trigger, what would go wrong and a small fix. Finding nothing is a valid result.

End with one plain line: `VERDICT: FIX` if anything needs changing, including any new test failure, otherwise `VERDICT: PASS`.
