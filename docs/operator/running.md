# Running a deployment

Once a deployment is running, it mostly looks after itself. This page explains
what it does on its own, what you should keep an eye on, what to do when
maintenance fails, and what it costs.

## What happens automatically

The control Worker has a cron trigger that runs every hour. Each run:

- queues maintenance for up to 100 active tenants that are due for it.
  Maintenance runs garbage collection, checks stored objects, and retires
  access-token keys.
- deletes the data of up to ten tenants that are being removed.
- deletes stored files that no cache in any tenant uses any more.
- retires control keys that are due to be retired.
- wakes the tenants that still have upgrade migrations to finish and have
  stalled or haven't been woken yet. A woken tenant then keeps working on its
  own. See
  [When a deploy stops before finishing](./upgrading.md#when-a-deploy-stops-before-finishing).
- refreshes the list of tenants that the Workers use to decide which requests to
  accept.

An active tenant becomes due for maintenance when it has work to do, or when six
hours have passed since its maintenance eligibility was last reconciled. For
garbage collection, a cache of the tenant must have changed or have an expired
retention root or grace period, and the [collection interval][] must have passed
since the cache was last collected. See [Garbage collection][]. Each hourly run
queues at most 100 due tenants. Queue delivery, other due tenants and
maintenance failures can delay completion. Suspended tenants are skipped.

[collection interval]: #the-collection-interval
[Garbage collection]: ../admin/retention.md#garbage-collection

### The collection interval

The tenant Worker's `CUPBOARD_GC_MIN_SCAN_INTERVAL_SECONDS` variable sets the
collection interval: the shortest time from the end of one garbage collection of
a cache to the start of the next automatic one. It's a whole number of seconds
from 0 to 2592000 (30 days). If the variable is absent or empty, the interval is
six hours.

Any other value is an error once a cache of the tenant needs collection.
Automatic garbage collection of the tenant then fails, and the tenant Worker
logs the error each time it updates the tenant's maintenance eligibility. The
tenant stays due for maintenance until the value is corrected.

Set the interval on the tenant Worker in the Cloudflare dashboard.
`cupboard deploy` and `cupboard init` preserve this setting. Clear the variable
to restore the six-hour default. If you deploy from source, an explicit value in
`packages/server/wrangler.tenant.jsonc` overrides the dashboard setting.

A longer interval leaves unretained store paths in storage for longer and delays
the retirement of empty caches.

## Maintenance and the queues

The hourly job doesn't do tenant maintenance itself. It sends the work as
messages to the `cupboard-maintenance` queue.

If the queue consumer cannot process a message, it retries after one minute, up
to three times. After that, the message goes to `cupboard-maintenance-dlq`,
which cupboard does not consume. A failed tenant maintenance or removal pass
follows a different path: the consumer records the failure in D1 and
acknowledges the message. The hourly job can queue the tenant again while its
work is due.

Inspect each dead-letter message and the Worker logs before purging it. The
hourly job selects only bounded batches of due tenants and does not recreate
every kind of message. Check that the work completed or arrange another attempt
before you purge the message.

## What to watch

### Health

`/healthz` returns `ok` while the control Worker is running. `/_version` returns
the build that's deployed:

```sh
curl -fsS https://cupboard.example.workers.dev/healthz
curl -fsS https://cupboard.example.workers.dev/_version
```

Neither endpoint checks D1, R2 or the other storage services, so a healthy
response doesn't mean that reads and pushes are working.

### Logs

Both Workers have Workers Logs turned on, without invocation logs. Cloudflare
records a root span, with the outcome, wall time, method, URL and response
status, for a sampled share of invocations, which the trace sampling rate sets.
An invocation that is not sampled leaves no per-invocation record, except for
the failures and the costs that the Workers log. To follow the logs live, run:

```sh
wrangler tail cupboard
wrangler tail cupboard-tenant
```

The Workers send spans through the OpenTelemetry API, which a bridge maps onto
[Workers tracing][workers-traces]. Each server log record includes the active
span's `trace_id`, `span_id` and `trace_flags`. These are Cloudflare's native
trace identifiers, not the client's. `trace_flags` does not show whether
Cloudflare kept the trace. A runtime without the native tracing APIs, such as an
older `wrangler dev`, logs `Workers tracing is disabled` once per isolate and
records no spans.

The Wrangler configs set a trace sampling rate of 5% for each Worker, so
Cloudflare records one trace in 20. Cloudflare adds a span for each SQL
statement and bills trace ingestion and storage, so a Worker that runs many
statements pays for many spans. Cloudflare decides at the start of each
invocation whether to trace it, so a traced invocation records all of its spans
in that Worker. Cloudflare's documentation does not say whether a Worker that
another Worker calls follows the caller's decision. A trace of a control Worker
invocation might therefore have no spans from the tenant Worker, because each
Worker might sample on its own.

`cupboard deploy` sets `observability.traces.head_sampling_rate` on each Worker
to the value in that Worker's Wrangler config. `packages/server/wrangler.jsonc`
and `packages/server/wrangler.tenant.jsonc` set `0.05`. When a Worker's live log
settings differ from its config, or its live trace settings differ and the
config enables traces, `cupboard deploy` uploads the Worker even when the build
is unchanged, so a deploy replaces a rate that you set in the Cloudflare
dashboard. The comparison covers the log sampling rate, whether observability,
logs and invocation logs are on, and, when the config enables traces, whether
traces are on and the trace sampling rate.

A released CLI has these files embedded. To use another trace sampling rate,
change `head_sampling_rate` under `observability.traces` in both files and
deploy the working tree of a checkout of the release with
`cupboard deploy --from-tree` or `pnpm cli deploy`. The setting accepts a number
from 0 to 1, and 1 keeps every trace. `cupboard deploy` reads only `enabled`,
`logs.invocation_logs`, `logs.head_sampling_rate`, `traces.enabled` and
`traces.head_sampling_rate` under `observability`. Any other key there, such as
a misspelt `head_sampling_rate`, Wrangler's `logs.destinations` or a top-level
`head_sampling_rate`, is a configuration error. A released binary run without
`--from-tree` deploys its embedded bundles, even inside a checkout.

`cupboard deploy` sets `observability.logs.head_sampling_rate` in the same way.
Both Wrangler configs set it to `1`, which keeps every log record that
Cloudflare ingests. Leave it at `1`. With traces sampled, the logs are the only
record of a failure in an invocation that Cloudflare does not trace. A lower log
sampling rate would drop those records and would sample the logged figures that
the diagnostic reports.

Even at a log sampling rate of 1, Cloudflare can drop logs in two cases. On the
Free plan, [Cloudflare stops ingesting][pricing] new telemetry when the daily
allowance is used up, and resumes at 00:00 UTC. Data that Cloudflare ingested
before that stays queryable until its retention period ends. On a Paid plan,
Cloudflare keeps ingesting and bills usage beyond the allowance. On any plan,
Workers Logs applies a 1% head-based sample to an account for the rest of the
day after the account writes 5 billion logs in a day. Logs and failure records
from the periods in these two cases are missing.

A span whose operation throws, or whose request returns a 5xx response, records
`error.type` and an error status; a thrown error also records an exception
event. A failed maintenance reconciliation, which the tenant Durable Object
handles, records an exception event on the active span without marking it
failed. An exception event's message ends with up to five causes, and is
redacted and truncated as log text is. Logs and spans keep the SQL text and the
cause of a failed database statement, but not its bound parameters.

[workers-traces]:
  https://developers.cloudflare.com/workers/observability/traces/

The CLI writes diagnostic files only when `--log-file <path>` is supplied. Files
contain the existing structured logs at trace level, independently of the
console's verbosity. They include the active OpenTelemetry `trace_id` and
`span_id`, structured error causes, HTTP attempts, response and body failures,
retry outcomes, WebSocket events and subprocess completion counters.

```sh
cupboard --log-file /tmp/cupboard-push.jsonl.zst push \
  https://cupboard.example.workers.dev/t/acme /nix/store/...
```

The suffix selects streaming compression: `.zst` uses Zstandard level 3 with
frame checksums, `.gz` uses gzip, and other suffixes write plain JSONL. Each
invocation replaces its selected file. Use a distinct path for each concurrent
process. Files rotate after 10 MiB of uncompressed records, with two backups,
and use mode `0600`. The in-memory queue is bounded; overload produces a
dropped-record count. Normal shutdown flushes and closes the compressor. An
abruptly terminated process can leave an incomplete final frame or record.

Cupboard's GitHub Actions enable the same file logger automatically. Each
process writes a separate file in the job's shared diagnostic directory. The
first action uploads the directory from its post step after the other post steps
finish. Artifacts use the `cupboard-diagnostics-` prefix and expire after five
days, or sooner if the repository's artifact retention is shorter. Anyone who
can read the repository can download them. Older CLIs that reject `--log-file`
run without CLI file logging; the action's own logs remain available. An upload
failure produces a warning and does not replace the command's result.

To turn the upload off, set the reusable workflow's `diagnostics-artifact` input
to `false`. A job that uses the actions directly sets
`CUPBOARD_DIAGNOSTICS_ARTIFACT: false` in the job's `env` instead. The first
action's post step reads the variable, and a later step's `env` doesn't reach
it. Any value other than `true` or `false`, including an empty one, also turns
the upload off, with a warning.

Before the logger writes a record, it redacts credentials. The credential words
are `passcode`, `passphrase`, `password`, `secret`, `token`, `credential`,
`signature`, `authorization`, `cookie`, `privatekey`, or `private` and `key`
with one character between them, compared without regard to case. `access-key`,
`access_key` and `accesskey` also count as credential words where no letter,
digit, hyphen or low line follows them, so a name such as `access_key_id` stays
visible. The logger applies these rules:

- It replaces the value of a field whose name contains a credential word, and of
  a field named `body`, `requestBody`, `responseBody`, `headers`, `api-key`,
  `api_key` or `apikey`.
- In an argument list, such as the arguments of a command that could not start,
  it replaces the element after a credential option and the value of a
  `--option=value` element. A credential option's name contains a credential
  word, `api-key`, `api_key` or `apikey`.
- In text, it replaces the rest of the line after an `Authorization`,
  `Proxy-Authorization`, `Cookie` or `Set-Cookie` header name and its colon or
  equals sign.
- An `http` or `https` URL and the rest of its line become the URL's origin and
  path, or only its origin when the path contains a space, a quotation mark or
  an angle bracket. Text that does not parse as a URL becomes `[redacted URL]`.
- It replaces the value after a key that contains a credential word, `api-key`,
  `api_key` or `apikey`, followed by a colon or an equals sign, as in
  `token=value` or `"password": "value"`. `access-key` doesn't count here,
  because operation names such as `access-key:create` look like a key and its
  value; the `cupboard_ak_` rule below still replaces an access key in such
  text. It also replaces the value after a credential option and whitespace, as
  in `--access-key value`. A quoted value is replaced up to its closing
  quotation mark, or to the end of the text when it has none. An unquoted value
  ends at whitespace, and a key's value also ends at a comma, a semicolon or
  `}`.
- It replaces the credentials after `Basic` and `Bearer`, GitHub tokens with the
  `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` or `github_pat_` prefix and at least 20
  more characters, access keys, which start with `cupboard_ak_`, and JSON Web
  Tokens.
- It reads at most 8192 characters of a string and keeps at most 4096. A JSON
  Web Token that starts in the kept text but continues past the 8192 characters
  is replaced as well. A string that is cut ends with `[truncated]`.

A secret in another format can remain in the logs. The actions don't put access
keys or GitHub tokens on a command line.

Public requests receive a fresh `x-request-id` before authentication and
routing. Client HTTP and WebSocket logs record this response header and
Cloudflare's `CF-Ray` header. The server forwards its request ID through trusted
bindings and includes it in logs and native trace attributes. Incoming client
trace IDs are untrusted attributes; they do not determine server trace IDs,
parentage or sampling. The [native Workers tracing API][custom-spans] does not
currently support explicit span links, so client parent identifiers are recorded
as attributes. Cloudflare's account-level incoming trace-context acceptance must
remain disabled. Forward to origin is not needed for Worker bindings.

Each request runs in a `cupboard.request` span with the request ID, Ray ID,
method, path and response status; its duration is the request's elapsed time.
Apart from the failure records and the costs below, the span is the only
per-request record.

A failed request leaves a failure record in the Workers' logs. A failure record
is a log record at error or fatal level, or a record at warning level or above
whose `status` is 500 or more. The debug record `request finished` has the
status of the response too, but it is not a failure record. These places write
failure records:

- The control Worker, the tenant Worker and the tenant Durable Object each log
  `server fault response`, with the `status` of the response, for each 5xx
  response that a server fault produces. When the response renders an error, the
  record also has the error's name and code. A 5xx response from an expected
  refusal has no record. A route that returns a 5xx response without an error
  has a record with only the `status`.
- A Worker that returns a 5xx response from the tenant Durable Object or from
  the tenant Worker logs no second record. The component that produced the
  response has logged it.
- An error that no handler maps to a response logs `unhandled server error`, and
  an error that escapes the request handler logs `request failed`. Both are at
  the error level.
- In the commit socket, `commit refused` and `publication refused` have the
  `status` of the refusal. This includes the D1 overload refusal of a commit and
  of a publication, and a D1 call that missed its deadline.
- When an error escapes the handling of the entries of a `commit-batch` message,
  the tenant object logs
  `commit batch stopped after an error escaped per-entry handling` at the error
  level. It answers each unanswered entry with the error's status, or with
  status 500 for an error that it does not model. The frame has the error's
  retry delay only when the session negotiated `refusal-retry-after`.
- `response body deadline passed` has the status of the error that ends the
  body. The headers can already be sent, and then no 5xx response follows.
- `response body ended early` is at the error level. A narinfo or attestation
  body that the server sends to a client ended before its declared length,
  because the object's stream failed or the client disconnected. The headers
  have been sent, so no 5xx response follows. When a probe reads a narinfo or
  attestation body itself and the stream fails, the probe's 503 response has the
  failure record.

The warnings that sites log for the same error, for example
`request refused: database overloaded`, `tenant admission refused` and
`transition read failed`, describe the cause and have no `status`. When the
error that ends a body also reaches the component that serves the response, that
component adds no second record. A 5xx response from a server fault usually
produces one failure record, but some produce more.

Telemetry that earlier releases wrote has failure records only for the failures
that they logged at error level, such as `request failed` and
`unhandled server error`. Those releases did not log most 5xx responses that a
mapped error produced, such as an R2 outage, with a `status`. A diagnostic
window that includes older telemetry can therefore contain failure records and
still undercount the failures. A window in which Cloudflare dropped logs, as
described earlier in this section, undercounts them as well.

When the fetch of the tenant Durable Object rejects, the Worker's record depends
on how its error handler maps the rejection:

- A rejection that reports a retryable runtime fault, such as a Durable Object
  reset, becomes a 503. The Worker logs `retryable dispatch fault` and a
  `server fault response`, both at the warning level.
- A rejection that reports a D1 overload becomes a 503 in the same way. The
  Worker logs `request refused: database overloaded` and a
  `server fault response`.
- A rejection that reports a transient R2 failure becomes a 503 with
  `Retry-After: 5`, and the Worker logs a `server fault response`.
- Any other rejection becomes a 500, and the Worker logs
  `unhandled server error` at the error level.

The object can also log `request failed` at the error level when its own code
throws. It logs nothing when the runtime resets it before that code fails.

A request that Workers tracing does not sample leaves no record of its own
unless it has a failure record or logs a cost, as described below. At a trace
sampling rate of 5%, the trace figures in the diagnostic report below cover
about one request in 20, and a request that is missing from them may still have
been made.

Each request, RPC, maintenance pass and queue message that used billed storage
records it as `cupboard.cost.*` attributes on its span, such as
`cupboard.cost.rows_read`, `cupboard.cost.d1_calls` and `cupboard.cost.r2_get`.
Every request also records its matched route as `http.route`. The control Worker
and the tenant read handler record these on the request's `cupboard.request`
span. In the tenant Durable Object, each request runs in a `tenant-request` span
beneath `cupboard.request`, with `http.request.method` and `url.path`, and
records them there. A metered RPC to the tenant Durable Object runs in a
`tenant-rpc` span with `method`. A maintenance pass runs in a `maintenance-pass`
span with `cupboard.maintenance.pass`, a queue message in a
`maintenance-queue-message` span with `cupboard.maintenance.job` and
`cupboard.tenant`, and a tenant's initialisation and its maintenance-eligibility
drain in `initialise` and `maintenance-eligibility-reconcile` spans. Any other
RPC records its cost on the invocation's root span. When no recording span can
take a cost, such as a scope that outlives its invocation, the Worker logs it
instead, as `method finished` at info level or `request finished` at debug
level.

In an invocation that Cloudflare does not sample, the runtime can still report
the active span as recording. The Worker then puts the costs on that span and
does not log them, and the runtime discards the span. If the runtime reports the
active span of an unsampled invocation as not recording, the Worker logs the
costs of that invocation, so some costs of unsampled invocations might appear in
logs.

The attributes are sampled with their trace, so a total that you sum from spans
covers only the sampled invocations. It also contains only the costs that
recording spans recorded, so a cost that the Worker logged is not in it. Divide
a span total by the trace sampling rate to estimate the span costs of all
invocations, which at a rate of 0.05 means multiplying by 20. The division is
undefined at a rate of 0, which records no traces. The estimate has more error
the fewer traces it covers. A total from logs covers only the costs that no
recording span recorded, so it is not a total for all invocations. Do not scale
it. The diagnostic report sums the rows read and written from spans and from
logs separately, and scales neither.

Each publication entry of a commit-socket message that reaches admission runs in
a `publication` span with `cupboard.publication.operation_id`; the span also
covers the entry's commit. Once admitted, the span records
`cupboard.publication.is_replay`, `cupboard.publication.requires_upload` and
`cupboard.publication.recovery_deadline`. On the `tenant-request` span, upload
planning records `cupboard.upload.paths` and `cupboard.cache.generation`, and a
read-access token exchange records the number of requested resources as
`cupboard.access.resources`. A `commit.socket.close` span records
`cupboard.socket.close_code` and `cupboard.socket.was_clean`.

Responses receive their request ID after cache lookup. Cached responses exclude
request IDs, trace context, client correlation headers and their `Vary` tokens.
A cache hit therefore receives a new request ID.

Extract a diagnostic artifact and pass its directory to the tracing script:

```sh
pnpm diagnose:push --client-logs /tmp/cupboard-diagnostics \
  https://github.com/acme/app/actions/runs/123/job/456
```

The report lists diagnostic artifacts for the workflow run and reads plain,
compressed and rotated files from the supplied directory. It reports attempt and
response counts, failures, recovery, cancellation, dropped records and
incomplete files. It counts probe attempts that missed their deadline and probe
attempts whose response body failed partway, separately from the final outcome
of each logical probe. Three such attempts exhaust a replay-safe probe, and one
exhausts a replay-unsafe probe. HTTP deadline aborts are not caller
cancellation. The report excludes both from transport-failure counts and reports
HTTP attempt deadlines and caller cancellations separately. Older transport
failures without a classification are reported as unclassified. The GitHub job's
recorded times bound the query. Without a job URL or `--since`, client
timestamps bound the query with an allowance of one minute on either side for
clock differences.

When client logs are supplied, the report selects server activity by returned
request IDs, Ray IDs and exact client trace/span pairs in untrusted server
attributes. It follows the matching server request and native trace identifiers
to include related logs and spans. Concurrent jobs are excluded unless their
records share a matching identifier. Path/time candidates are reported
separately and do not select server activity. Client trace IDs never identify
native server traces.

To follow reads across both Workers in one report, add
`--control-worker cupboard` to the default tenant-Worker query. To restrict a
long job to its failure interval, supply both `--from` and `--to` as UTC
timestamps. This interval overrides the job timing and cannot be combined with
`--since`:

```sh
pnpm diagnose:push --client-logs /tmp/cupboard-diagnostics \
  --worker cupboard-tenant --control-worker cupboard \
  --from 2026-10-26T01:26:00Z --to 2026-10-26T01:29:00Z
```

When native trace IDs are already known, add `--trace-id <id> [id...]` to
retrieve only those traces. Supply the control and tenant trace IDs separately;
the client OpenTelemetry trace ID is not a native trace ID. The query batches
identifiers and pages both Workers through one bounded query pool. The report
labels identifier-filtered retrieval as deliberately partial. Omit `--trace-id`
to retrieve the interval before selecting activity through the client logs.

Without client logs or a trace-ID filter, the report covers the whole query
window, which can include concurrent jobs. A quiet interval does not identify a
job boundary. Server telemetry can be sampled, delayed or unavailable, and
clocks can differ. An unmatched client record does not prove that the server did
not execute the request. These diagnostics do not change retry limits or make
replay-unsafe operations safe to repeat.

[custom-spans]:
  https://developers.cloudflare.com/workers/observability/traces/custom-spans/
[pricing]:
  https://developers.cloudflare.com/observability/pricing/#when-you-reach-your-allowance

Dependency metadata probes run in the control Worker. Their
`cache-metadata-probe` spans record the upstream OpenTelemetry trace and span
IDs, requested path count, found and missing counts, continuation status and
outcome. Each probe also records the cache's public or private access and the
number of canonical narinfo read attempts. A public page checks path authority
in one database query and reads canonical narinfos only for present paths. The
path-set fingerprint identifies repeated page requests without recording their
request bodies. The diagnostic groups fingerprints by the cache request path, so
checking the same paths in different caches produces separate groups. A repeated
fingerprint can indicate a retry or another check of the same page; it does not
prove a repeated build or upload.

From a repository checkout, use the diagnostic script with a GitHub Actions job
URL and `--worker cupboard` to inspect the control Worker's activity. Use
`--worker cupboard-tenant` to inspect canonical narinfo reads and publication
work. The diagnostic groups metadata pages by their upstream trace ID when the
deployed spans include that attribute. It reports summed request durations and
the observed wall-clock interval separately because requests can overlap.

Cloudflare's native trace IDs remain separate from the upstream OpenTelemetry
trace IDs. The upstream attributes connect the client check to the native Worker
spans; they do not change Cloudflare's native span parentage. A job's time
window alone cannot distinguish its requests from other concurrent jobs.

To find recorded HTTP 500 responses during the last 48 hours, query both
Workers:

```sh
pnpm diagnose:push --worker cupboard --since 2880 --status 500 \
  --hostname cupboard.example.workers.dev
pnpm diagnose:push --worker cupboard-tenant --since 2880 --status 500 \
  --hostname cupboard.example.workers.dev
```

`--since` is in minutes. A status query requires either `--since` or a GitHub
Actions job URL, or an explicit `--from`/`--to` interval. `--hostname` restricts
the query to one request host; omit it to query every hostname for the selected
Worker. Add `--json` to get the matching requests with their timestamps, request
IDs and trace IDs. URLs in the report exclude credentials, query parameters and
fragments.

This mode queries the root spans that Cloudflare keeps. Each root span has the
response status. It also queries the invocation logs of telemetry from before
the Workers stopped writing them. `--hostname` matches the root span's
`server.address` or the invocation log's Host header. Errors inside an open
commit WebSocket or an RPC invocation do not necessarily produce an HTTP 500
response. Cloudflare's retention limits which responses can be found.

The query reads root spans, and Cloudflare records root spans only for the
traced share of invocations, 5% in the Wrangler configs, so a status query finds
about one matching request in 20. The logs record the failures of untraced
invocations, but this mode does not select them. To count them, run the
diagnostic without `--status` and read the `Logged failure records` summary row,
and `logged failure records` in each operation's row. The records themselves are
in Workers Logs: filter on the error or fatal level, or on a warning-level
record with a `status` of 500 or more.

### R2 read failures

Waiting for `R2Bucket.get()` to return has a total budget of 15 seconds. An
enclosing storage deadline can shorten that budget. The server retries only
completed native rejections for internal error (10001), unavailable service
(10043) and rate limiting (10058), with at most three attempts and jittered
backoff inside the same budget. Missing objects and conditional metadata-only
results are not retried. Retries stop before consuming the invocation's
subrequest reserve. See [R2 error codes][r2-errors] for the provider
definitions.

A pending native `get()` is not retried within the same server request. When the
wait times out, or recognised transient rejections exhaust the attempt limit,
HTTP reads return 503 with `Retry-After: 5`. The timer ends before the caller
consumes the returned stream. A healthy NAR stream can continue beyond 15
seconds. A body failure does not repeat `get()` or replay bytes, and this policy
does not change write retries.

A narinfo read, and a read of an attestation list or bundle, has its own
deadline of 20 seconds, which also covers its body. When such a body stops
arriving and the deadline passes, the server ends the body early, and the
`cupboard.storage.stream` logger writes the warning
`response body deadline passed` with the operation, the object key, the declared
length and `deadlineMs`, the time in milliseconds that remained for the body
when it started. The Workers runtime also logs an uncaught exception for that
invocation. Any other early end of such a body, a failed object stream or a
client that disconnects, makes the same logger write `response body ended early`
at the error level, with the operation, the object key, the declared length, the
response's status and the error. The record cannot tell those two causes apart.
A read whose earlier steps leave its body less than a second returns 503 with
`Retry-After` before the body starts.

The `path-info` and `attestation-info` probes of a default or named cache have
the same 20-second deadline, which covers every narinfo or attestation list that
the probe reads from R2. When one of those bodies misses the deadline, the same
warning records it, and the probe returns 503 with `Retry-After`. A refusal by a
private-cache `path-info` probe or an `attestation-info` probe also logs one
warning, `request refused: cache facts unavailable`, whatever the number of
paths that failed. The warning has the tenant, the request's method and path,
the failed `step` and the underlying `error`. The step is `narinfo-object-read`
for a private cache and `attestation-list-read` for `attestation-info`. For a
public cache, `path-info` reads each narinfo through Workers Cache from the
tenant Worker, and the narinfo deadline in the tenant Worker covers that body.
Each refused read logs its own warning in the tenant Worker, with the step of
the read that failed, so a refused public probe can write one warning for each
path. The tenant object answers the `path-info` probe of a reuse view without a
read deadline.

Other reads that a cache request makes before it answers log the same warning
with their own step. A 503 with the message
`Cache facts are temporarily unavailable` therefore has that warning, or
`transition read failed` when a deployment transition read in the tenant object
failed. The second warning has a `step` and an `error` but no tenant.

In the control Worker, the deadline of a narinfo read or a probe of a default or
named cache starts before admission and also covers it: the membership filter
and marker reads from the Cache API and KV, the D1 reads, a migration of the
tenant's cache catalogue and the check of a read token. For every other request
below a tenant URL, including writes, admission and the check of a read token
share a budget of 20 seconds, which does not cover the route's work after them.
Admission that is still waiting when its deadline passes returns 503 with
`Retry-After`.

A request that the Worker forwards to the tenant Durable Object must receive the
object's response headers within a deadline, when the object's work for the
request is bounded in time. A read whose worst case fits within admission's
20-second budget, such as `nix-cache-info`, the public key or an attestation,
gets what remains of that budget and returns 503 with `Retry-After` when the
object does not answer in time. A token exchange or revocation, the commit
WebSocket upgrade and an admin procedure that the object completes within a
fixed time, such as closing a cache or removing a root, get 110 seconds and
return 504 without `Retry-After`, because the object can still complete the
request. A request that waits behind several other requests' critical sections
can miss this deadline even when the object is healthy.

Requests with work that grows with the page or with the number of rows have no
deadline: `missing-paths` and `path-info` probes of a reuse view,
`missing-paths` probes of a cache, upload previews, negotiation, planning and
confirmation, `check` pages, collection and verification passes, root writes
that set targets, root target listings, attestation writes, and the unpaged
lists of sessions, reuse views, OIDC trust rules and policies. A reuse view's
`nix-cache-info`, narinfos and NARs have no deadline either, because their worst
case can exceed the read budget. When a deadline passes, the Worker cancels the
request, discards any answer that the object sends later, and logs the warning
`tenant object response deadline passed` with the request class (`kind`) and
`deadlineMs`. The deadline ends when the headers arrive, so it does not limit a
streamed body or an open WebSocket.

The control Worker sends a public narinfo or NAR read to the tenant Worker,
which must return the response headers within a deadline. A narinfo GET, and the
narinfo reads of a public `path-info` probe, get what remains of admission's
20-second budget, so they end within the CLI's 30-second attempt; the rounds of
a probe share it. The tenant Worker runs its work for a public NAR up to the
response headers within a budget of 60 seconds. When that budget passes, the
tenant Worker returns 503 with `Retry-After` and logs the warning
`tenant Worker NAR budget passed` with `budgetMs`. The control Worker waits for
a NAR's headers for that budget plus a 10-second margin. A read that misses the
control Worker's deadline returns 503 with `Retry-After`, and the control Worker
logs the warning `tenant Worker response deadline passed` with `kind`
(`narinfo`, `path-info-narinfo` or `nar`) and `deadlineMs`. Neither deadline
limits a NAR body that is streaming.

The native binding has no abort option for `get`. A timed-out operation can
continue after the server returns 503. The server observes late rejection and
cancels a late unused body once, best-effort within the invocation's lifetime.
Cleanup does not prove that Cloudflare cancelled the underlying operation. A
client retry can overlap abandoned work in an earlier invocation.

Each logical read runs in an `r2-get` span, which records the
`cupboard.storage.operation_id`, a bounded `cupboard.storage.object_key`, the
budget, the enclosing deadline's remaining time when the read started
(`cupboard.storage.remaining_budget_ms`), the outcome and the attempt count. The
recorded time excludes body transfer. A read cut off by a cancelled invocation
has no outcome or attempt count. The `cupboard.storage.read` logger records only
retries, failed reads, late completion and cleanup, at debug level, with the
read's `storageOperationId` and `objectKey`.

The diagnostic report includes `get()` lifecycle records, native R2 outcomes,
invocation outcomes and invocation wall time separately from span duration.
Missing-object probes are separate from native read failures. A read's lifecycle
shows its `r2-get` span, or its outcome log when it has no span, and its
retries, with their attempt, error code and delay, its late completion and its
cleanup. A span without terminal response attributes has an unknown outcome,
even if its duration is zero or its metadata says `OK`. Cancelled invocations
can force-close spans, so the recorded span duration can understate the elapsed
time. A missing terminal record does not prove that the backend did not execute
the operation.

Verify both deployed Worker revisions as well as the action or CLI revision.
Updating only the client does not enable server deadlines. After deployment,
compare normal read latency, timeout counts, late completions and log volume. A
bounded 503 improves failure handling but does not establish the cause of an R2
stall.

[r2-errors]: https://developers.cloudflare.com/r2/api/error-codes/

### Durable Object resets

A tenant's Durable Object runs some steps in a critical section, which keeps
other requests to the object waiting. If one section runs for about 30 seconds,
the runtime resets the object and fails every request in progress, with the
error
`A call to blockConcurrencyWhile() in a Durable Object waited for too long`. The
server gives each section a 25-second budget.

Each section opens a `critical-section` span with a `label` attribute. The label
is the RPC method, request or maintenance pass that entered the section, such as
`record-verifications` or `attestation-inheritance`. A reset section never
finishes, and the runtime force-closes its span with the warning
`span_not_ended`. When a section reaches its budget, the tenant Worker logs a
`critical section over budget` warning with the `label`, `budgetMs`, `elapsedMs`
and `pendingSubrequests`. The list contains each unfinished D1, R2 or
cache-purge call of the section, with its `operation`, such as `d1.batch` or
`r2.delete`, and its `elapsedMs`. A call stays in the list after its own
deadline ends, until the binding returns. The span records the same facts in its
`overBudget`, `budgetMs`, `elapsedMs` and `pendingSubrequests` attributes, the
last as a JSON array. A section that finishes within its budget writes no log
record. Neither does a section that an enclosing, shorter deadline stops, such
as the remaining budget of a verification RPC.

### Maintenance failures

When a tenant's maintenance or removal fails, the failure is recorded in the D1
table `tenant_maintenance_failure`. Each row shows the tenant, how many times in
a row it has failed, the last error, and when it last failed and last succeeded.
To see the table:

```sh
wrangler d1 execute cupboard --remote \
  --command 'SELECT * FROM tenant_maintenance_failure'
```

If a tenant keeps failing, the last error and the Worker logs from around that
time are the place to start.

A verification attempt for a newly uploaded NAR fails when R2 returns an error,
or when the staged object changes while the queue consumer reads it. It also
fails when 60 seconds pass without the consumer completing a read of up to 1 MiB
from the staged object. When the commit declared the compressed object's hash
and size and the attempt also writes the NAR's canonical object, that limit is
30 seconds. The attempt then also fails when the write receives no bytes for 30
seconds, which covers the work after the last read and R2's answer to the write.
The tenant Worker records failed upload verification and publication attempts in
`pending_upload.settle_failures`. `last_settle_error` contains a controlled
failure category. Retries start after 30 seconds and double up to ten minutes.
The tenant Worker's `pending upload verification failed` log includes the upload
ID, category, phase, failure count and error class, code and status, without
provider messages or URLs. It also includes the store path hash when the server
can read the upload's stored metadata. A stored decode verdict remains available
while publication retries, so the next attempt does not decode the NAR again.

The tenant Worker logs a warning when the commit socket refuses an entry because
of a server fault. A server fault is an error with status 500 or above that is
not an expected refusal. A refused commit or commit-batch entry gets a
`commit refused` warning. A publication entry that fails before the server
accepts it, or while the server replays it, gets a `publication refused`
warning. A publication entry whose commit fails after the server accepted it
gets a `commit refused` warning, like any other commit.

The Worker logs no warning for an expected refusal, which is a normal step of
the protocol even when its status is 5xx. These are a request to resend an
entry, an expired push lease or recovery deadline, a publication whose state or
path changed, a publication whose staged bytes are still being deleted, a
contended object incarnation, and a full storage quota (507). It also logs no
warning for a refusal with a status below 500, such as a 409
`generation-conflict`. Three failures are logged once by another record, so they
get no warning for each entry. A database overload is logged as
`request refused: database overloaded`. A failure to read the session's grants
is logged once for the message as `commit session grants could not be read`. A
failed publication expiry is logged as `publication expiry failed`.

`commit refused` has the fields `uploadId`, `sessionId`, `errorName` and
`errorStatus`. A commit that the session sends itself, as a `commit` or
`commit-batch` message, also has `op` and the session's cache. A commit that
follows the acceptance of a publication entry has neither. The record has
`storePathHash` when the server could read the upload's stored metadata or
received the hash in the message. `publication refused` has `operationId`,
`operation` (`publish` or `subscribe`), `storePathHash`, `sessionId`,
`errorName` and `errorStatus`. Both records have `errorCode` when the error has
a code. They do not include the error message.

The queue consumer logs its own `pending upload verification failed` warning
when it abandons an upload. The warning includes the stage that was running
(`fetch`, `read` or `decode`) and the error's name, message and stack. Unlike
the tenant Worker's log, this warning records the error's own message, so it can
include R2 error text. For every newly uploaded NAR that it decodes, the
consumer also logs a `pending upload verification finished` event with the
outcome (`verified`, `nar-hash-mismatch`, `nar-size-mismatch`, `undecodable`,
`file-hash-mismatch` or `file-size-mismatch` when the staged object differs from
the client's declaration, `missing`, `abandoned`, or `aborted` when the pass
budget ends before verification finishes), the number of compressed bytes that
it read and NAR bytes that it decoded (`compressedBytes` and `narBytes`), the
number of chunks of up to 1 MiB that it decoded (`reads`), and the duration in
milliseconds.

The same event describes how the consumer read the object ahead of the decoder
with ranged gets into the isolate's pool of 8 MiB buffers:

- `ranges` is the number of ranged gets.
- `rangeBufferMisses` is the number of blocks that found every buffer in use at
  least once. A block can still get a ranged get later, when a buffer becomes
  free first. A high value means that concurrent verifications in the same
  isolate were sharing the four buffers.
- `rangeBudgetSkips` is the number of blocks that found, at least once, that the
  invocation's subrequest allowance could not cover a ranged get and a new head
  after it. A high value means that the pass was close to its subrequest
  allowance.
- `peakRangeBuffers` is the largest number of buffers that the verification used
  at once.
- `lostRangeBuffers` is the number of buffers that a cancelled or failed read
  kept. The pool allocates a new buffer in place of each one, so the isolate
  uses more than the pool's 32 MiB until the runtime frees the kept buffer.
- `rangeBufferAllocations` is the number of buffers that the isolate's pool has
  allocated so far. It stays at four or less unless reads have kept buffers.

Both log lines identify the upload by its upload ID and store path hash, and
include the NAR hash and NAR size that the client declared (`uploadId`,
`storePathHash`, `narHash` and `narSize`).

Each newly uploaded NAR whose promotion to a canonical object has started
records exactly one `nar-promotion` span, when its upload leaves verification.
The span is sampled with its trace. Its attributes start with
`cupboard.promotion.` and include `upload_id`, `store_path_hash` and `nar_hash`.
`outcome` is the upload's final status: `servable`, `absent`, `over-quota` or
`mismatch`. An upload that leaves verification before a promotion starts, for
example because its bytes failed verification, records no span. The span's own
duration covers giving up a canonical object version that the upload reserved
and did not publish. It does not cover the promotion.

`mode` describes the upload's last promotion attempt. It is `copy` when the
tenant Worker attempts to copy the staged object after verification, including
when it finds the canonical object already present. It is `fused` when the queue
consumer attempts to write the canonical object while verifying the upload,
which happens only for a commit that declared the compressed object's hash and
size. The CLI declares these values when `commit-batch` advertises `blob=1`.

The span also has these attributes when the last attempt reported them:

- `bytes`: for `fused`, the compressed bytes that the consumer read; for `copy`,
  the size of the compressed object;
- `duration_ms`: for `fused`, the time from the start of the staged read until
  the write ended; for `copy`, the duration of the copy;
- `r2_error_code`, R2's error code when R2 refused or failed the write or the
  copy, such as 10037 when the bytes don't match the expected SHA-256.

A `fused` attempt has no `bytes` or `duration_ms` when the queue consumer
stopped during the write without reporting it. For a servable upload,
`commit_to_servable_ms` is the time in milliseconds from the client's first
commit to publication.

The tenant Worker logs `nar promotion attempt failed` when a copy throws an
exception other than a digest mismatch. The queue consumer logs the same event
when a write throws an exception or the verification pass ends during a `fused`
write. Mismatch verdicts produce no attempt-failure event. The event includes
`uploadId`, `storePathHash`, `narHash`, `mode`, `bytes`, `durationMs` and
`r2ErrorCode`. Its `outcome` is `failed` for an exception or `aborted` when the
pass ends during the write.

Publication operations negotiated with `publication-v1` have a hard recovery
deadline 24 hours after first commit acceptance. Retries, credential renewal,
reconnects, progress and suspension do not extend that deadline. Accepted work
can finish after its push lease expires, but an expired push cannot start new
transfers or publications. A recovery-expired result returns temporary failure
status 75 and requires a fresh push. Completed publications keep their normal
retention; the recovery deadline does not expire canonical objects.

Upload verification and attestation inheritance stop after twelve failed
attempts or 24 hours of eligible time. Eligible time starts with the first
attempt and includes active backoff time. Suspension stops this clock. Budget
continuations and active claim leases do not increase the failure count, and a
client retry does not reset either limit. Alarms use the earliest retry or lease
deadline.

An exhausted upload that has no committed reference deletes its staging object
and reports `absent`. It releases its reservation, unless another started upload
of the same path and NAR shares it. The CLI returns temporary failure status 75.
A legacy upload can then negotiate a new upload. An exhausted publication
without a committed reference fails, so a resend of the same operation receives
the stored `absent` verdict and the client must start a fresh push. A committed
upload keeps its reference, charge and retention decision. When another upload
of the same path and NAR made the charge, the exhausted publication stays
accepted: its session receives `absent`, and a resend of the same operation
receives `settled`. Durable cleanup queues publication repair and inheritance
before removing its pending marker. Failed cleanup retries after ten minutes
without another verification attempt.

A commit queues inheritance only when the path may have attestations in the same
cache or in a public cache of the tenant. A path that was committed before the
tenant applied migration 0097 counts as one that may have attestations. An
attestation that is attached to a source cache after the commit is inherited
only if the commit queued inheritance and the queue has not read that source
yet.

Inheritance retries start after one minute and double up to one hour. When the
CAS object of a source bundle is still being written, inheritance waits for it.
The wait does not count as a failed attempt. Consecutive waits start at one
minute and double up to one hour. The next wait starts at one minute again after
an attempt fails, or after an attempt gets past the bundle that the previous
attempt waited for. An attempt gets past that bundle when it inherits a bundle,
skips a bundle that is unavailable or already inherited, or skips a source cache
that has been deleted, made private or no longer has bundles for the path. The
next wait can also start at one minute again when the path is published to
another source cache. Neither a retry delay nor a wait extends past the point at
which the path reaches 24 hours of eligible time. The next drain then exhausts
inheritance.

Exhausted inheritance releases the queued source-deletion deferral and retains
safe category, cache, path and generation diagnostics in
`attestation_inheritance_failure` for seven days. The same narinfo generation
cannot restart inheritance after those diagnostics expire. A new generation gets
a new retry budget. To restore evidence after exhaustion, attach existing
bundles explicitly with [cupboard attest attach], or publish a new generation.
Explicit attachment remains available for the exhausted generation.

[cupboard attest attach]: ../reference/cli.md#cupboard-attest-attach

### Trust rules without a repository pin

The deployment refuses to add a trust rule for the GitHub Actions issuer,
`https://token.actions.githubusercontent.com`, unless the rule requires an exact
`repository_id` or `repository_owner_id`. It still matches stored rules without
either claim. Each time a token exchange or a read acquisition through such a
rule succeeds, the Worker logs the warning
`OIDC trust rule without a repository pin matched`. The tenant Worker logs it
for tenant trust rules, and the control Worker for control trust rules. The
record has these fields:

- `plane`: `tenant` or `control`.
- `tenant`: the tenant's slug, for a tenant trust rule.
- `rule`: the rule's ID.
- `issuer`: the rule's issuer.
- `repositoryId` and `repositoryOwnerId`: the token's `repository_id` and
  `repository_owner_id` claims, which identify the repository that used the
  rule.

The record doesn't include the token. The Worker logs it only after an exchange
or acquisition through the rule succeeds, so the records show the rules in use
and the repositories that use them. An unused rule never appears, and neither
does a rule whose exchanges are all refused, for example because they request
grants that the rule doesn't give. To find every such rule, run
`cupboard oidc-trust list` in each tenant and `cupboard control-oidc-trust list`
for the control plane. Both mark the rules with `Repository pin: None`. Ask each
tenant's administrators to replace their rules, and replace the control trust
rules yourself. See
[GitHub rules must pin the repository](../ci/trust-rules.md#github-rules-must-pin-the-repository).

### Upgrade progress

`cupboard deployment status https://cupboard.example.workers.dev` shows the
state of each schema transition and how many tenants still have migrations to
finish. See [Upgrading](./upgrading.md#when-a-deploy-stops-before-finishing).

### Storage

Tenant administrators can see how much storage their tenant uses with
`cupboard usage`. The R2 dashboard shows the total size of the bucket.

## Capacity and cost

cupboard uses Workers, Durable Objects, D1, R2, Workers KV and Queues. Check
Cloudflare's pricing for your plan. In general:

- R2 storage is usually the largest cost. R2 doesn't charge for egress, so
  serving NARs costs you requests rather than bandwidth.
- Every narinfo and NAR that a client fetches is a Worker request. The Free
  plan's daily request limit is only enough for small deployments.
- On the Free plan, the CPU time for each request is limited to Cloudflare's
  Free allowance. Each request can also make at most 1,000 calls to other
  Cloudflare services. When you deploy on the Free plan, `init` prints a warning
  that cupboard's own CPU limit wasn't applied.

You can cap each tenant's storage with a quota. Set it when you create the
tenant, or later with [`tenant set-quota`](./tenants.md#changing-a-quota).
There's no way to limit how many requests a tenant makes.

## Backups

Nothing is backed up automatically.

- D1 keeps
  [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
  history, so you can restore the database to an earlier point in time.
- cupboard has no command or procedure to export or restore a tenant's Durable
  Object storage.
- The R2 bucket doesn't have versioning turned on.

Treat a deployment as something that you can rebuild from your CI, not as the
only copy of anything.
