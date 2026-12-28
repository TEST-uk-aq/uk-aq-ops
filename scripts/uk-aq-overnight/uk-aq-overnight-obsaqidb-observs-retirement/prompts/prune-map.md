## Your pass: map Prune Daily's Obs AQI DB dependencies (read only)

This pass prepares stage 3 and is separate from the stage 2 limit on Prune: change nothing, and ignore the WHO changes.

Read stage 3 of the plan, then trace every use of Obs AQI DB by Prune Daily in `TEST-uk-aq-ops` (worker, workflow, shared code) and the functions it calls in `TEST-uk-aq-schema`.

Give a table with file and line, what it does, and whether it exists only to maintain the secondary observation copy, is independent of it (for example task health), or is unclear. Then list the deletion and publication safeguards that must stay, the contract sections stage 3 would need to change, and open questions.
