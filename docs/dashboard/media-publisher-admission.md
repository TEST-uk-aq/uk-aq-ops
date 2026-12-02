# Media publisher admission in the Ops dashboard

The hosted and local compatibility dashboards use the same `dashboard/assets/media.js`. Their authenticated Media proxies already forward the recheck and article detail routes to Media Admin.

The article row and detail use Media’s latest `last_result`. The detail also shows the saved restriction evidence, last check in UTC, next scheduled check and exhausted automatic retries. A confirmed current password or protected headline is distinct from a historical restriction and an inconclusive latest check. The recheck response identifies a skipped cooldown or active lease so the dashboard can display it immediately.

After rechecking an existing article, the dashboard reads its Media detail again and updates the open modal, the loaded article row and the status choices for selected rows. Media’s `can_approve` controls availability for normal approval and the Media mutation checks it again. Older responses use the existing hold indicator and display a status refresh when the response has no per-request result.

Deploy the Media correction to TEST before the Ops Pages update. Update the local compatibility checkout to exercise the same asset. Use the Media publisher-admission acceptance runbook for article 78925, skipped rechecks and the controlled approval check. Keep external publication destinations disabled or unselected throughout acceptance.
