### Trace sampling at 5%

`cupboard deploy` now sets the trace sampling rate of both Workers to 0.05, so
Cloudflare records one trace in 20. Both Wrangler configs also set the log
sampling rate to 1, and `cupboard deploy` sends it, which keeps every log record
that Cloudflare ingests. Earlier releases did not manage either rate. A Worker
kept a rate that had been set in the Cloudflare dashboard, and otherwise
recorded every trace and every log record.

Even at a log sampling rate of 1, Cloudflare can drop logs in two cases. On the
Free plan, Cloudflare stops ingesting new telemetry when the daily allowance is
used up, and resumes at 00:00 UTC. On a Paid plan, Cloudflare keeps ingesting
and bills usage beyond the allowance. On any plan, Workers Logs applies a 1%
head-based sample to an account for the rest of the day after the account writes
5 billion logs in a day. Logs and failure records from the periods in these two
cases are missing. [Running a deployment][running] describes them.

[Cloudflare Observability pricing][pricing] applies to Workers Logs and Workers
Traces ingestion and storage from 1 December 2026 on Free, Pro and Business
plans, and from the next contract renewal on Enterprise plans. Cloudflare adds a
span for each SQL statement, so a Worker that runs many statements pays for many
spans.

The next deploy replaces a rate that you set in the Cloudflare dashboard. To
keep another trace sampling rate, change `head_sampling_rate` under
`observability.traces` in `packages/server/wrangler.jsonc` and
`packages/server/wrangler.tenant.jsonc` in a checkout of the release, and deploy
it with `cupboard deploy --from-tree` or `pnpm cli deploy`. Leave the log
sampling rate at 1: the logs are the only record of a failure in an invocation
that Cloudflare does not trace. [Running a deployment][running] describes the
settings.

After the upgrade, a query over spans sees about 5% of requests. The
`cupboard.cost.*` attributes on the spans are sampled with them, so a total that
you sum from spans is an estimate. It contains only the costs that recording
spans recorded, so a cost that the Worker logged is not in it. Divide it by the
trace sampling rate to estimate the span costs of all requests. The division is
undefined at a trace sampling rate of 0, which records no traces. The traces
that `pnpm diagnose:push` reads are sampled in the same way, and it labels the
figures that come from them as sampled. It also reads Worker logs, which have a
log sampling rate of 1. Cloudflare can still drop logs in the two cases
described above. Because traces are sampled, a failed request can appear in the
report without a trace.

Telemetry that earlier releases wrote has failure records only for the failures
that they logged at error level, such as `request failed` and
`unhandled server error`. Those releases did not log most 5xx responses that a
mapped error produced, such as an R2 outage, with a `status`. A diagnostic
window that includes older telemetry can therefore contain failure records and
still undercount the failures.

The `--json` output of `pnpm diagnose:push` reports figures from traces and from
logs in separate fields. The old fields combined the two. A script that reads an
old field gets `undefined`. The `Analysis` object changes as follows:

- `invocations` is replaced by `tracedInvocations`, the number of sampled
  traces, and `loggedInvocations`, the number of distinct request IDs in the log
  records. The old value was the larger of the two.
- `totals.rowsRead` and `totals.rowsWritten` are replaced by
  `totals.spanRowsRead` and `totals.spanRowsWritten`, which sum the
  `cupboard.cost.*` attributes on spans, and `totals.logRowsRead` and
  `totals.logRowsWritten`, which sum the costs in log records. Span totals cover
  only the sampled invocations. Log totals cover only the costs that no
  recording span recorded. The old fields were the sum of the two, and no new
  field has that sum.
- `totals.errors` is replaced by `totals.logFailureRecords`, the number of log
  records that are failure records, and `totals.erroredTraces`, the number of
  sampled traces that recorded an error. The old value added the traces that
  recorded an error to the log records with a 5xx `status`, at any level. That
  included the debug record `request finished` and left out error-level records
  without a `status`. `totals.logFailureRecords` counts the records that
  `isFailureRecord` accepts: a record at error or fatal level, or a record at
  warning level or above with a `status` of 500 or more. It can therefore differ
  from the old count for the same telemetry. No new field gives the old total.
- Each entry of `groups[].operations[]` replaces `rowsRead`, `rowsWritten` and
  `errors` with `spanRowsRead`, `spanRowsWritten`, `logRowsRead`,
  `logRowsWritten`, `logFailureRecords` and `erroredTraces`. They mean the same
  as the fields of `totals`, for one operation.
- In the verdict of kind `traces-unavailable`, `busiest.rowsRead` is replaced by
  `busiest.logRowsRead`, the rows read in the log records of the busiest
  operation.

[pricing]: https://developers.cloudflare.com/observability/pricing/
[running]: ../running.md#logs
