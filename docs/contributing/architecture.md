# Architecture

This page explains how cupboard is built. It starts with the big picture, then
describes each Cloudflare resource and what it stores, then follows the main
requests through the system. The last sections cover keys, how tenants are kept
apart, and how upgrades work.

It's written for contributors and for anyone reviewing the design.
[PLAN.md](../../PLAN.md) records how the design came about. This page describes
what the code does now.

## The big picture

cupboard is a Nix binary cache. Nix downloads store paths from it, and the
`cupboard` CLI and CI jobs upload store paths to it. One deployment serves many
tenants, and each tenant has its own caches, keys and access rules.

A deployment runs entirely on Cloudflare. If you haven't used Cloudflare's
platform before, these are the pieces that cupboard uses:

- A **Worker** is a script that handles HTTP requests. It keeps no state between
  requests.
- A **Durable Object** is a single instance of a class, with its own private
  SQLite database. Each object has a name, and every request for that name goes
  to the same instance. cupboard uses one object per tenant.
- **D1** is a SQL database that every Worker in the deployment can share.
- **R2** is object storage, like S3. cupboard keeps NAR files and other large
  blobs there.
- **KV** is a key-value store. Reads are fast, but updates can take a while to
  reach every location.
- A **queue** keeps jobs for a Worker to process later, with retries.

A deployment has two Workers, one Durable Object class that serves tenants, two
D1 databases, one R2 bucket, two KV namespaces, and a queue with a dead-letter
queue. The diagram shows how they connect:

```text
                  Nix clients, cupboard CLI, CI jobs
                                 |
                                 v
 +--------------------- control Worker (`cupboard`) ---------------------+
 |  bare host: /control/* (oRPC), /token, /signup, JWKS, health         |
 |  /t/<tenant>/...: admission, private-read auth, write gate, dispatch |
 |  cron: hourly, enqueues maintenance   queue consumer: runs it         |
 +----+-------------+---------------+------------------+----------------+
      |             |               |                  |
      | service     | Durable       | D1, R2, KV       | Queue
      | binding     | Object RPC    |                  |
      v             v               v                  v
 +----------------------------+  +---------+  +------------------------+
 | tenant Worker              |  | D1      |  | cupboard-maintenance   |
 | (`cupboard-tenant`)        |  | R2      |  | (DLQ: -maintenance-dlq)|
 |  CachedTenantReads:        |  | KV x2   |  +------------------------+
 |   public reads via         |  +---------+             ^
 |   Workers Cache            |       ^                  | tenant-verify
 |  CupboardServer DO,        |-------+------------------+
 |   one per tenant, SQLite   |
 +----------------------------+
```

The D1 box represents the shared `CUPBOARD_DB` database. The control Worker also
binds a separate `CONTROL_DB` database, which the tenant Worker never receives.

The names in the diagram and below are those of the default deployment. A
deployment with a deployment name (`cupboard deploy --deployment-name`) uses
that name in place of `cupboard` at the start of every resource name, and its
own rate-limit namespace ID. `withDeploymentName` in
`packages/cli/src/deploy/deployment-name.ts` derives the names. See [Several
deployments on one account][several-deployments].

[several-deployments]:
  ../operator/deploying.md#several-deployments-on-one-account

Every request arrives at the **control Worker**. Requests to the deployment
itself, such as the operator's admin API, are handled there. Requests under a
tenant URL, `/t/<tenant>/...`, are checked by the control Worker and then either
answered directly or passed on to that tenant's Durable Object.

The **tenant Worker** is a separate script that contains the Durable Object
class. It can't be reached from the internet. The next section explains why it's
separate.

Here's how the work is shared out:

- NAR and narinfo downloads are served straight from R2, by the control Worker
  or by the tenant Worker's `CachedTenantReads` entrypoint. They don't wake the
  tenant's Durable Object.
- Pushes, admin requests and token exchanges go to the tenant's Durable Object,
  which owns everything specific to one tenant. The NAR bytes in a push are the
  exception. The CLI uploads them straight to R2.
- Facts shared between tenants, or needed by the control Worker, are in D1.
- Background work, such as garbage collection and checking uploaded bytes, runs
  from the queue.

## The two Workers

### The control Worker

The control Worker is called `cupboard`, and its configuration is
`packages/server/wrangler.jsonc`. It's the only public entry point. It handles
three kinds of work.

On the **bare host**, meaning the deployment URL with no tenant in the path, it
serves the control surface:

- the control-plane admin API, under `/control/`;
- the control token endpoint, `POST /token`;
- the first-operator claim, `POST /signup`;
- the GitHub webhook, `POST /github/webhooks/<tenant>/<key id>/<version>`;
- the control plane's JWKS and OAuth metadata;
- the health and version endpoints, `/healthz`, `/_health` and `/_version`.

Under a **tenant URL**, `/t/<tenant>/...`, it's the tenant's front door. It
checks that the tenant exists (this is called admission), authenticates reads
from private caches, and makes the final decision on whether a write is allowed.
It then passes the request on to the tenant's Durable Object when needed.

A cache's read probes are the procedures of `readContract`, at paths relative to
the cache URL. The control Worker serves them through an oRPC handler in
`routing/read-app.ts`, mounted at each cache prefix. They accept the same
credentials as the Nix routes, but refuse a request with a 401 and a Bearer
challenge. The handler reports the errors that it decides as the contract's
typed errors. Tenant admission refuses a request before the handler runs, and
its refusals keep the server's general error responses. A request is authorised
from its path within the admission deadline, before the handler reads its body.
Availability and attestation probes report cache state; the metadata probe
returns complete narinfos for a bounded page of store paths. For public caches,
the metadata probe admits the page once and reads each canonical narinfo through
`CachedTenantReads`, so each entry uses the existing Workers Cache. Private
pages read committed versions and bounded R2 bodies. Each page checks its source
scope; the client's traversal across pages and sources is not an atomic closure
snapshot.

A reuse view's `missing-paths` and `path-info` probes are the procedures of
`reuseViewReadContract`, at paths relative to the view URL. The tenant object
serves them through an oRPC handler that authorises `view:content-read` on the
view in the path. A public view grants it to every request; an unknown view
grants it to no request. The control Worker splits an availability page into
chunks and sends each chunk to the object with the original request's headers,
so the object admits and authorises each chunk. When the Worker cannot parse the
page, it sends the body to the object unchanged, and the object's handler
reports the error. When the body is over the limit, the Worker sends the request
to the object unread, so the object authorises the request before it refuses the
body's size. When admission refuses the request, the Worker also sends it to the
object unread, so the object reports the refusal in the same error form as the
cache probes. A metadata page goes to the object unchanged. The object verifies
the selected candidates, rechecks the view revision and authorises the request
again before it returns the page.

`POST /api/v1/attestation-info` discovers stored attestation descriptors for a
cache. The same route is available under a named-cache prefix. It accepts up to
32 unique store-path hashes, optional exact predicate-type filters and an
optional expected scope version. Several predicate types match any of those
types. An omitted filter returns every descriptor. Entries preserve request
order and distinguish missing paths from published paths with an empty list.
Published entries include the current NAR hash and each matching descriptor's
digest, predicate type and size. Discovery reports metadata; bundle verification
checks the signer, issuer, predicate and NAR subject.

The Worker reads committed D1 reference generations and canonical R2 lists with
at most six simultaneous object reads. Requests are limited to 64 KiB, lists to
1 MiB and responses to 4 MiB. A partial page reports `nextIndex` after the
processed prefix. The next request submits the remaining hashes and the previous
page's `scopeVersion` as `expectedScopeVersion`. Lifecycle or access changes
produce a `READ_SCOPE_CHANGED` refusal. Private pages revalidate the request's
credential before returning. Malformed and oversized lists produce typed errors;
provider failures remain temporary failures. Generation checks retain the
existing acceptance of public lists without valid generation metadata.

The read capability header advertises `attestation-info-v1`. Clients may use
bounded individual list reads when this capability is absent. An authentication
or storage failure does not permit fallback.

The GitHub webhook route, `POST /github/webhooks/<tenant>/<key id>/<version>` in
`github/webhook-handler.ts`, accepts deliveries for one webhook access key. It
makes no D1, KV or Durable Object call. It validates the path parameters (404),
requires an `X-Hub-Signature-256` header of the form `sha256=` and 64 lowercase
hexadecimal digits (403), and reads at most 1 MiB of body with a counting reader
(413). A request whose `Content-Length` exceeds 1 MiB gets 413 before the
handler reads any of the body. It then verifies the HMAC of the exact bytes in
constant time. The secret is the HMAC of the canonical JSON array of a label,
the tenant, the key ID and the version, keyed with a deployment key slot. The
handler tries the current slot and then the other slot when it is set (403 when
neither matches). Only a verified body is parsed: the handler requires JSON
(415), a body that parses as UTF-8 JSON and a delivery GUID (400). A
`pull_request` delivery with action `closed`, and a `meta` delivery with action
`deleted`, each become one message on the maintenance queue (202, or 503 when
the send fails). A verified delivery of any other event or action, such as
GitHub's `ping`, gets 204. Setup's ping check relies on that answer. The message
contains the signed fields that processing needs, the key ID and version from
the URL, the SHA-256 of the body, the slot that verified it, and the request's
ID, Cloudflare ray ID and trace and span IDs. Workers tracing records no links
between spans, so the consumer records these fields on its own span and log
records. The handler records its outcome and the key slot on the request span as
`cupboard.github_webhook.outcome` and `cupboard.github_webhook.key_slot`.

The queue consumer reads the tenant's status from D1 and passes a message for an
active tenant to the tenant object's `processGithubWebhookDelivery`. In one
critical section, the object loads the webhook key and refuses a delivery whose
key is absent, whose version is older than the key's, or whose signed repository
is not the key's actor. When the key has a recorded hook id, a `meta` deletion
of another hook is recorded as `hook-mismatch`. Any other `meta` deletion
deletes the key. For a closure, the object derives the cache name
`gh-<repository id>-pr-<number>` from the signed fields, instantiates the key's
grant template with the signed pull request number, checks the key's creator
against the current trust rules, and authorises `caches.close` with the
access-key principal. A closure is stale when the cache was created or one of
its roots was written after the pull request closed, or when the cache was
reopened at or after that time. The object writes the outcome to
`github_webhook_delivery` in the same transaction as any close or key deletion.
The table is keyed on the body's SHA-256 and the key ID. A later delivery of the
same body to the same key replaces the entry, unless the entry closed a cache or
deleted the key. A failure on the queue's last attempt is recorded as `failed`,
with the failure's class, before it is rethrown. The
`github-webhook-delivery-retention` maintenance pass deletes entries after 30
days, 256 at a time.

It also runs the **scheduled work**: the hourly cron trigger, and the consumer
for the maintenance queue.

### The tenant Worker

The tenant Worker is called `cupboard-tenant`, and its configuration is
`wrangler.tenant.jsonc`. It defines the `CupboardServer` Durable Object class,
and a second entrypoint called `CachedTenantReads`, which serves public reads.

It also defines a second Durable Object class, `VersionedR2ObjectRollbackGuard`,
which has no binding, so nothing can create an instance of it. Cloudflare
refuses to deploy an earlier Worker version across a change to a Worker's
Durable Object classes, so this class stops a rollback of the tenant Worker to a
version from before the change to versioned R2 object keys.

The `blob-reference-read-authority` expansion provides read-only aliases for
shared reference and cache-lifecycle storage. Current Workers query those
aliases and defer reference changes until contraction completes. Lifecycle
writes use the preceding physical table before contraction and refuse retryably
while the contract step runs, so the mandatory local projection can finish.
After both serving builds are verified, one D1 batch renames the physical tables
to the alias identifiers. The preceding reference identifiers become authority
views that exclude revoked paths and demoted references. The preceding
cache-admission identifier becomes an empty view, so a preceding request whose
first admission query runs after contraction is refused before it can serve R2
content. A request admitted before contraction may finish its response. Current
Workers use the physical lifecycle table and retain the cache's access mode.
Preceding writes fail against the read-only views; D1 rolls back their entire
charge batch.

Both Workers also export `PathReadAuthorityRollbackGuard`, an unbound SQLite
Durable Object class. [Cloudflare's class lifecycle checks] prevent version
rollback across its introduction. The contract marker makes preceding CLIs
reject a fresh deployment against this database. Interrupted uploads or
contraction return retryable errors for reference changes until the transition
completes.

[Cloudflare's class lifecycle checks]:
  https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/

It has no `workers.dev` route and no preview URLs. Its default `fetch`
entrypoint answers every request with 404. The control Worker reaches it in two
ways only:

- through a service binding, `CUPBOARD_TENANT`, to call `CachedTenantReads`;
- through an external Durable Object binding, `CUPBOARD_DO`, with
  `script_name = "cupboard-tenant"`, to call a tenant's object.

### Why there are two Workers

The split keeps the control plane's signing key away from tenant code.

Within a single Worker script, every binding is visible to every Durable Object
class that the script defines, and that includes secrets. A D1 binding also
gives access to the whole database, not just some tables.

The control plane's signing key is stored in `CONTROL_DB`, wrapped with
`CONTROL_KEY_WRAP_SECRET`. The tenant script binds neither the control database
nor the wrapping secret. The separate database also prevents tenant code from
inserting verification keys, trust rules or administrator records.

Both scripts bind `CUPBOARD_DB`. Tenant code remains trusted with its shared
store and registry. Commit batches check tenant status, charge usage and insert
references in that database.

## The tenant Durable Object

Each tenant has one `CupboardServer` object. The control Worker finds it with
`idFromName(<slug>)`, where the slug is the tenant's name in its URL, such as
`acme`. The object uses SQLite-backed Durable Object storage.

The object owns everything that belongs to one tenant alone. That includes:

- the tenant's identity, in the `tenant_identity` table: its slug, issuer,
  audience, owner, and a configuration version that only ever goes up;
- its caches, in `cache_identity`;
- its committed narinfos, each with a generation counter per store path;
- pending uploads, their verification results, and durable publication
  operations;
- staged-object cleanup queued for deleted cache identities;
- retention roots, what they point at, grace deadlines, and the state of garbage
  collection;
- the keys that it signs narinfos with, in `signing_key`, and the keys that it
  signs access tokens with, in `auth_key`;
- OIDC trust rules, refresh-token families, and reuse views.

The object also runs the tenant's HTTP app, in `do/server.ts`. The app serves:

- the tenant's oRPC admin procedures;
- the tenant token endpoint;
- the commit WebSocket that the CLI uses during a push.

Background work for the tenant runs from the object's alarm.

The object's schema migrations live in `packages/server/drizzle`. The object
applies them to its own database.

### Root incarnations

A retention root keeps the `retention_root_target` rows whose `incarnation`
equals the root's own. Incarnations come from the tenant's work sequence, so no
two roots of a tenant share one, and `retention_root_target_incarnation_idx`
finds the rows of one incarnation. A root that an earlier version of cupboard
created has no incarnation, and neither have its rows, until a change gives it
one.

A write that changes a root's targets gives the root a new incarnation and
writes the requested targets into it. A row that the root already has for a
requested path moves into the new incarnation. The write then records a
`retention_root_release` row, a root release, for the old incarnation when that
incarnation still has a row. Removing a root deletes the root row and records a
root release. A collection scan's `expire-roots` phase does the same for each
expired root. A write decides that the targets are unchanged by counting at most
one more of the root's rows than it requests and reading each requested target
by its primary key. Deciding whether to record a root release reads at most one
row of the old incarnation. A write therefore reads a number of target rows that
grows with the number of targets that it requests, not with the number of the
root's targets, and a removal or an expiry reads at most one target row.

A requested path can have a row in an incarnation whose root release is still
pending, for example when a root is created again before the drain reaches its
old rows. The write moves that row into the root's incarnation, and the drain
then cannot find the row. In the same transaction, the write therefore grants
the pending root release's deadline to the path. It reads the root release
through `retention_root_release_root_idx`.

A root release records the deadline that it grants, decided when the root
releases its targets: the cache's grace period from the replacement, the removal
or the recorded expiry, or, for a root of a closed cache, the close's deadline
and the root's retention epoch. The drain reads up to 128 target rows of a root
release at a time, through `retention_root_target_incarnation_idx` for a
released incarnation and through `retention_root_target_legacy_idx` for rows
without an incarnation, so it reads only rows that it releases. In one
transaction it grants the deadline to the paths whose narinfo rows were created
no later than the root release, and that a closed root's epoch covers, and
deletes the rows. Until then the released rows remain collection seeds, so a
released path has a seed or a deadline until the deadline passes. The
`root-release` maintenance pass drains the root releases of every cache that is
not being torn down, and a request that records a root release arms the alarm. A
scan's `expire-roots` phase drains the root releases of the scanned cache, and
the scan seeds only after none is left.

Earlier versions of cupboard write target rows without an incarnation, and their
attach leaves an existing row unchanged. A root of this version would not keep
the rows that such a version wrote to it, and a pending root release could
delete them. The migrator therefore records migration 0084 with the
`verified-contraction` state, as it does 0052. Every earlier version refuses the
state on any migration but 0052, so it can't run against a tenant that has
applied 0084.

A root row also stores `target_count`, the number of target rows of its
incarnation, so `roots.list` reads one row for each root whatever the number of
targets. The statements that change a root's targets keep the count up to date,
and each of them writes the root row at most once. A write that gives a root a
new incarnation stores the number of requested targets, and a write that finds
the targets unchanged stores the same number. An attach counts the paths that
the root already keeps, by reading the root's rows for the attached paths, and
adds the number of the other paths. When a commit reclaims a reserved narinfo
row, it deletes the path's target rows in every root of the cache and subtracts
one from the count of each root whose incarnation had one of those rows. The
drain of a root release deletes only rows of a released incarnation, so it
changes no count.

The deletion finds the path's rows through `retention_root_target_path_idx`, an
index on `(cache_id, store_path_hash)`. The `roots` phase of a collection scan
reads the same index in path order, one page at a time. Neither statement reads
the target rows of other paths. Both must read rows of every incarnation, so the
index is not partial. Each target row costs one more index entry when it is
inserted.

A root that existed before migration 0085 has no count, and the listing counts
its target rows instead. The `root-target-count-backfill` maintenance pass
counts these roots in rowid order, up to the highest rowid at the time of the
migration, and records its progress in `root_target_count_backfill`. It counts
one root per statement and stops once the row budget is spent, so a pass always
counts at least one root. An earlier version would change targets without
updating the count, so the migrator records 0085 with the `verified-contraction`
state as well.

A name without a root row has no live targets: `roots.targets` returns an empty
page for it, and the publication replay treats its paths as not attached. A late
attach by an earlier version of cupboard can leave target rows without an
incarnation under such a name. Removing the name, or creating a root under it,
records a root release for those rows when it has at least one and no root
release of them is pending. The first check reads through
`retention_root_target_legacy_idx`, so it reads no row of a released
incarnation, and the second reads through `retention_root_release_root_idx`, so
it reads none of the cache's other pending releases. The removal response
reports the release to a client that sends the `root-remove-leftover-targets`
capability. An attach to a run root that no longer exists adds no target and
logs a warning. A removal or an expiry can delete the root between a run's
negotiation and a later commit or verification. The run's next negotiation binds
the root again.

### Collection scans

A collection scan decides which paths of one cache to keep. The `expire-roots`
and `expire-grace` phases remove expired roots and passed grace deadlines, and
then delete the marks and frontier that an earlier scan left. The scan then
decides the cache in memory when it can, and otherwise in resumable phases.

A scan in memory reads the cache's narinfo rows, follows the edges of the
retained paths in JavaScript, and deletes the paths that it did not reach. When
it deletes nothing, it writes only the cache's row in
`garbage_collection_input`. The whole scan is one synchronous step. No request
can write to the cache during it, so it needs no write barrier, and it does not
stop when the row budget is spent. Limits on the size of the cache bound the
step: at most 20,000 paths, 1,000,000 references and build inputs of retained
paths, and 2,000 paths to delete. A pass whose earlier work has already spent
the row budget does not start one.

A cache over one of these limits, or with stored edges that are not valid, goes
to the resumable phases. The scan row in `garbage_collection_scan` records the
phase and cursor, so the scan continues across invocations. The row also records
a scan whose expiry phases do not finish in one invocation, and the next
invocation can still decide that cache in memory. The `roots` and `grace` phases
queue every root target and grace path in `garbage_collection_frontier`. The
`mark` phase takes a page of paths at a time from the frontier, records them in
`garbage_collection_mark`, and queues the paths that their narinfo rows refer
to. The `collect` phase deletes the narinfo rows without a mark, and the `clear`
phase deletes the scan's marks and frontier.

The mark phase keeps the paths that it discovers in memory until the run of mark
steps in an invocation stops, and then writes the ones that it has not marked to
the frontier. A path that is discovered and marked in the same run therefore
costs a mark and no frontier row.

A narinfo row refers to other paths in two columns. Each column is a JSON array
of store path basenames. `references_json` lists the path's runtime references.
`build_inputs_json` lists its build inputs, which are the outputs that its
derivation used when it was built. The column is NULL when no build inputs are
recorded. The publication that creates a row records its build inputs, as
[Pushing store paths](#pushing-store-paths) describes. `POST /build-inputs` adds
build inputs to rows that exist. It stores the union of the stored and the given
sets with the higher of the two versions, and it writes nothing for a row when
neither changes. It refuses to store more than 8,192 build inputs, more than
1,000,000 bytes of them, or more than 1,500,000 bytes together with the row's
references, so repeated requests cannot grow a row without bound. It reads the
rows of its entries one at a time, in request order, and looks each one up by
store path as well as hash, so a row of another store path matches nothing.
SQLite counts the row's stored build inputs with `json_array_length`, which
reads the stored value but does not load it into JavaScript. A row whose value
is not a JSON array, that lists more than 8,192, or that has build inputs
without a version or a version without build inputs is reported invalid without
being loaded into JavaScript. The same query returns the stored value only when
the entry fits in what is left of a budget of 32,768 stored and given build
inputs for each request, so the request loads and parses only the sets that it
records. At the first entry that would go over the budget, it stops reading rows
and defers that entry and every later one, so a resent suffix reads only its own
rows. When the union leaves the stored set as it was, it updates only
`build_inputs_version`. The narinfo update barrier fires for every update that
sets `build_inputs_json`, even to the same value, so writing the unchanged set
would queue a marked path again. `POST /build-inputs/clear` sets the build
inputs and version of up to 128 rows to NULL, and `GET /build-inputs/<hash>`
reads them for one row. The mark phase walks the references and then the build
inputs as one sequence. A retained path therefore also keeps the build inputs
that the cache has. It also keeps the paths that those inputs keep in turn.

The mark phase queues a referenced path whether or not the cache has a narinfo
row for it, and it marks an absent one. It queues a build input only when the
cache has a narinfo row for it. An absent build input therefore costs index
reads and writes no rows. A build input that is published later is kept from
then on, because the row of the path that needs it still lists it. Recording
build inputs does not set `inputs_changed`, so it does not by itself make a scan
due. Clearing a row's build inputs sets `inputs_changed`, because the paths that
only those build inputs kept become collectable. A scan that marked such paths
before the clear keeps them, and the next scan decides them.

A mark step reads the arrays of up to `phaseStepSize` paths, one row for each. A
path with more than `phaseStepSize` entries takes several steps of its own. Each
of these steps walks up to `phaseStepSize` entries, and the scan row's
`reference_cursor` records the position in the sequence of the last entry
walked. A step reads only its own entries, with `json_extract`. The rows that a
step reads therefore do not grow with the length of the arrays.

Requests write to the cache between the invocations of a resumable scan.
Triggers on the retention and narinfo tables form the write barrier. They queue
the paths that such a write can make reachable:

- An insert into `retention_root_target` or `retention_grace`, or a change of a
  row's path, queues the path while the cache's scan is in the `roots`, `grace`,
  `mark` or `collect` phase. The seed phase that reads the table can already
  have passed the row's page, so the seed phases need the barrier too. A row
  written in the `expire-roots` or `expire-grace` phase is read by the seed
  phases that follow.
- An insert into `narinfo` queues the path while the cache's scan is in the
  `mark` or `collect` phase. A push inserts the row when it first reserves the
  path, before its upload commits. The scan therefore keeps a path that arrives
  after the mark phase has walked the paths that refer to it. Before the mark
  phase, no path has been walked, so the walk finds a path that arrives then
  like any other.
- A change to the `references_json` or `build_inputs_json` of a marked path
  queues the path again, and the mark phase walks the path again.

No insert barrier queues a path in the `clear` phase. That phase deletes the
frontier after collection has finished, and inserts that kept adding frontier
rows there could keep the scan row from ever being deleted. The narinfo update
barrier fires only while the path's mark remains, and the `clear` phase deletes
the marks before the frontier. The narinfo insert also sets `inputs_changed`, so
the next scan decides whether to keep a path that this scan kept only because of
the barrier.

A scan that cannot finish keeps its scan row. This happens, for example, when a
path's stored references or build inputs are malformed and every pass fails on
them. Every path reserved in the cache then adds a frontier row, so the frontier
grows until the stored data is fixed.

A scan ends without collecting when no root target or grace path of the cache
has a narinfo row, unless the scan expired a root or the cache is grace-managed.
This guard protects a cache whose roots were all removed by mistake. A scan in
memory checks it on the rows that it has read. In a resumable scan, each step of
the `roots` and `grace` phases checks its own page of seeds for a narinfo row,
until one page has one, and records that seed in the scan row's
`present_seed_hash`. When the mark phase ends, the guard reads that seed's
narinfo row by its key. A failed settle can delete a reserved row after its page
was read. When the recorded seed has no row any more, the scan ends without
collecting, and the deletion sets `inputs_changed` so the next scan seeds again.
The guard does not read the marks, because the narinfo insert barrier marks
every path that arrives during the scan, including paths that nothing retains.

A pass refuses to collect while any of these triggers is missing, because SQLite
drops a table's triggers when a migration rebuilds the table. See
`barrierTriggers` in `do/garbage-collection-service.ts`.

## Storage

### D1

The shared `CUPBOARD_DB` database stores tenant registry and store state. Both
Workers bind it. Its migrations are in `packages/server/drizzle-d1`.

The control Worker alone binds `CONTROL_DB`. Its migrations are in
`packages/server/drizzle-control-d1`. It contains `control_auth_key`,
`control_trust`, `global_admin`, `control_refresh_session_family`,
`control_refresh_session_member`, `control_consumed_subject_nonce` and
`tenant_maintenance_failure`. Signup, refresh rotation, nonce consumption and
revocation keep their complete batches within this database.

Each database has its own migration digests and `deployment_transition` rows.
The target's `control_database_ready` row identifies the source database and
switches control requests to the target after copy and key validation. The
shared `control_database_split` row freezes legacy mutations and records copy
completion. See [Control database cutover][control-database-cutover] for upgrade
and recovery requirements.

[control-database-cutover]: ../operator/upgrade-notes/control-database-split.md

The remaining tables in `CUPBOARD_DB` include:

| Table                                   | What it stores                                                                                                                                     |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tenant`                                | The list of tenants: status, owner identity, config version and maintenance position. Its retired static read-credential columns are always empty. |
| `tenant_cache_read_credential`          | Nothing. The table is retired, and no runtime service reads or writes it.                                                                          |
| `cache_lifecycle_storage`               | Each cache's access mode, generation, read revision and deletion time.                                                                             |
| `path_read_revocation`                  | Per-path revocation fences and pending demotion of readable references.                                                                            |
| `blob_state`                            | The set of verified NARs, shared by all tenants: hashes, sizes, compression, and the deadline for reaping.                                         |
| `blob_ref_storage`                      | One reference for each committed narinfo version, from a tenant's cache to a NAR hash. These references authorise NAR reads.                       |
| `tenant_blob`, `tenant_cas_blob`        | Which NARs and attestation bundles each tenant uses, for counting storage.                                                                         |
| `tenant_usage`                          | Each tenant's usage counters and quota. A `CHECK` constraint refuses a charge that would go over the quota.                                        |
| `cas_object`, `attestation_ref_storage` | Stored attestation bundles and their references.                                                                                                   |
| `object_incarnation`, `object_deletion` | Bookkeeping for versions of R2 objects, and scheduled deletions.                                                                                   |
| `deployment_transition`                 | The state of each schema transition that the deploy has started.                                                                                   |
| `deployment_phase`                      | The deployment phase that v0.0.34 and v0.0.35 read. The deploy keeps it up to date for a rollback to those releases.                               |
| `local_step_wake_cursor`                | No longer read. A later transition's contract migrations will drop it.                                                                             |
| `manifest_state`                        | Kept for older databases. Nothing reads it.                                                                                                        |
| `tenant_maintenance_eligibility`        | Hints about which tenants to wake.                                                                                                                 |
| `instance_config`                       | The deployment's instance name.                                                                                                                    |
| `backfill_purge_pace`                   | One row with the earliest time at which any tenant's signing-key backfill may send its next cache purge request.                                   |

Some of these tables are written by only one party. A tenant's Durable Object is
the only thing that writes that tenant's `blob_ref` and `tenant_blob` rows.
`blob_state` is shared. Any tenant's object writes to it when it promotes
verified bytes, and the control Worker's reapers write to it when they delete
objects.

### R2

cupboard stores every object in one bucket, `cupboard-blobs`, bound as `BLOBS`.
The key tells you what an object is:

| Key                                                         | What's stored there                                                                                 |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `nar/<narHash>.<n>.nar.zst`                                 | Verified NARs, compressed with zstd. They're shared between tenants. `<n>` is the incarnation.      |
| `nar/<narHash>.nar.zst`                                     | Incarnation 1 of a NAR, in the legacy key form.                                                     |
| `staging-v2/<tenant>/<pushId>/<operationId>.nar.zst`        | NARs awaiting an idempotent publication commit.                                                     |
| `staging/<pushId>/<uploadId>.nar.zst`                       | Legacy uploads awaiting verification. Their credentials permit writes below `staging/<pushId>/`.    |
| `staging/<pushId>/attestations/<uploadId>`                  | Attestation bundles awaiting attachment, removed when their pending row expires or by R2 lifecycle. |
| `cas/<sha256>.<n>`                                          | Attestation bundles, stored by the hash of their content and shared. `<n>` is the incarnation.      |
| `cas/<sha256>`                                              | Incarnation 1 of an attestation bundle, in the legacy key form.                                     |
| `t/<tenant>/narinfo/[generation/<g>/][<cache>/]<hash>`      | Signed narinfos, ready to serve, one for each tenant and cache.                                     |
| `t/<tenant>/attestations/[generation/<g>/][<cache>/]<hash>` | The list of attestations for each store path.                                                       |

The `generation/<g>/` part of a key only appears from a cache name's second
generation onwards. When you delete a cache, its generation goes up by one. A
new cache with the same name then uses different keys, so it can't read anything
left over from the old one.

A shared NAR or attestation bundle is stored as a numbered version, its
**incarnation**. The `object_incarnation` table records the current incarnation
of each object and whether it is pending, live or absent. A tenant's Durable
Object reserves an incarnation before it writes a shared object.

Incarnation 1 uses the legacy key form, without a number. Releases from before
the table wrote objects under that form, and the migration that created the
table registered them at incarnation 1. A Worker of such a release can still
write one during an upgrade, and the reapers register it. An object stays at
incarnation 1 while it is live, so its narinfos use the unnumbered URL.

When an object has no row in `object_incarnation`, the first reservation creates
a row at incarnation 2 (`firstVersionedObjectIncarnation` in
`blob/object-incarnation.ts`), so every new object is written under a numbered
key. The same reservation queues any incarnation-1 object of that hash for
deletion after the late-write horizon (`lateWriteTombstoneHorizonMs`, 86
minutes). The `blob_state` or `cas_object` row of an incarnation-1 object may
already be deleted while an edge cache still serves a response for its immutable
key. Without the row, nothing records that the old object existed, so a new
object under the unnumbered key would share its URL with the cached response.
Numbering from 2 avoids that.

Once the current incarnation is absent, the next reservation takes the next
number. A caller can supply a reservation owner. When it does and another
owner's reservation is still pending, the reservation also advances to the next
number and queues the other owner's incarnation for deletion. A new object
therefore never reuses the key of an earlier one. A narinfo's URL contains the
incarnation, so a cached narinfo refers to the object version that existed when
the narinfo was written.

A reference to a shared object is written only while that version remains. Every
write in an entry of the commit pipeline's charge batch, and every write of the
attestation reserve batch, requires two things. The `blob_state` or `cas_object`
row must still record the incarnation that the caller checked, and the
`object_incarnation` row, if one exists, must record that incarnation as live.
Each write in an entry checks the same condition, so an entry is applied
completely or not at all. A refused NAR entry becomes a `deferred` commit (see
step 6 of [Pushing store paths][pushing-store-paths]). A refused attestation
attach returns 503 with `Retry-After: 1`, and the client retries it. The retry
uses a live version of the bundle if one exists by then, and otherwise promotes
the staged bundle as a new version.

[pushing-store-paths]: #pushing-store-paths

Cache deletion revokes access before it changes local state. Its local
transaction marks the cache deleted, records `cache_teardown` under its
identity, and deletes the rows that refer to the cache by key: its managed
retirement, its count of narinfo rows, its legacy retention policy, and the
tenant-wide collection position and the verification cursor when they point at
it. Each statement changes at most one row, so the deletion costs the same for
every cache. The cache's narinfo, root, grace, upload and scan rows stay in
place. A trigger decrements the count for each narinfo row that is deleted. The
count is already gone when the drain deletes the narinfo rows, so the trigger
matches no row and writes nothing.

From that transaction on, code that reaches a deleted cache's rows through the
cache's id treats them as absent. A reservation writes no narinfo row, a charge
or a reservation release treats the cache's rows as superseded, and confirming
grace or attaching a run-root target for the cache does nothing. A commit that
resolved the cache earlier, or that concedes to the cache's committed path,
fails with `CacheNotFoundError`. Verification does not claim the cache's
uploads. Publication expiry fails the cache's accepted operations without
reading a narinfo row, and every reader of an operation sees an accepted
operation of the cache as failed with `absent`. The upload status and a
commit-session subscription report the cache's uploads as `absent`. An
attestation attach refuses the cache's uploads, garbage collection does not scan
the cache, the verification scan and the integrity check skip its paths, and the
signing-key backfill neither re-signs nor counts them. The backfill's queries
still read each of those paths whose signature is older than the target until
the drain deletes it, because the signature index does not lead with the cache.
A request whose path contains a cache name resolves the cache by that name, so
it cannot start on a deleted cache. A request that resolved the cache before the
removal can still reach the cache after an `await`, as the commit described
above does. The upload status, the subscription and the attestation attach reach
a deleted cache through an upload or attestation id.

A commit session that accepted the `cache-removed-verdict` capability receives a
`verdict` frame with the status `absent` and the reason `cache-removed` for an
upload of the deleted cache. It receives the frame for a `commit`, a
`commit-batch` entry or a `publish-batch` entry that the removal refuses, for a
`commit` or `commit-batch` entry that it sends after the removal, and for a
subscription or a resent entry of the cache's upload or publication. It also
receives the frame for an upload recorded with its session when a teardown pass
deletes the upload before its verdict is decided, or when verification finds the
cache deleted. A client that accepts the capability treats the frame as a final
failure. An older client fails the whole session on a frame with a field that it
does not know, so a session without the capability receives a 404 for a commit
and `absent` from verification, from a publication's replay and from a teardown
pass that deletes the upload. An older client then negotiates the path again,
and the server refuses that negotiation because the push started before the
removal.

A push that started before the removal cannot create the cache again. The server
finds when a push started from its push ID: every push ID expires 24 hours after
the server issues it, so the issue time is the expiry less 24 hours, and the
server stores nothing per push. The server issues v3 push IDs, which record the
expiry in milliseconds, and a removal in the millisecond of the issue counts as
a removal before the push started. It still accepts v2 push IDs until they
expire. They record whole seconds, so a removal in the second of the issue
counts as a removal after the push started. For a push that started before a
removal of its named cache, `uploads.plan`, `uploads.negotiate`,
`attestations.negotiate` and `attestations.negotiateBundles` answer 410 with the
contract error `CACHE_REMOVED`, whose data gives the cache. `roots.set`,
`roots.ensure` and `roots.batch` answer the same when the request includes the
push ID. Publication admission refuses the push's entry with the `cache-removed`
verdict for a session that accepted `cache-removed-verdict`, and with
`generation-conflict` for any other session. Admission checks for the removal
before its generation checks, and again when they fail, so a removal during
admission also produces the removal's refusal. Apart from a root write without
the push ID, these are the requests of a push that can create a cache.
`uploads.confirmPresent` also answers 410 with `CACHE_REMOVED` when the plan's
generation belongs to the removed cache, and so does an attestation attach for
an upload of the removed cache. Those two requests never create a cache, so the
answer only tells the client why the push stopped. A push that starts after the
removal creates the cache again.

A client sends the push ID with its root writes only when the credential
response echoed `push-root-writes`, because older servers reject a root write
with a field that they do not know. A root write without a push ID is not part
of a push and creates a missing named cache, as before.

Alarm passes delete the rows in pages of 128 while the row budget lasts. The
alarm's earlier steps can spend the budget first, so within each pass the first
page that deletes rows runs whatever the budget, and every pass makes progress.
Pending uploads go first: their accepted operations fail with `absent`, their
staging keys move to `staging_cleanup`, and the canonical incarnations that they
reserved are given up. Pending attestations, root releases, root targets, roots,
grace deadlines, narinfo rows and the collection scan state follow. Each page of
narinfo rows is deleted in the transaction that queues their deletions at the
rows' generations. The passes also retire published state and delete staging
objects in pages of at most 1,000 keys while the maintenance budget permits. A
pass that has spent its row budget on deleting rows leaves retirement to the
next pass. The queue retains a page until R2 confirms its deletion, and the
teardown marker remains until no row of the cache is left and staging and
published-state cleanup finish. The indexed teardown header allows a pass to
reconstruct a missing teardown marker. Only staging keys enter this queue;
canonical NARs and bundles remain subject to shared-object reference accounting
and the reapers.

Earlier releases stored private caches under a `private/` name. A migration in a
later release moved those objects to the current keys.

Deployment preserves the legacy `cupboard-staging-reclaim` rule: completed
objects and incomplete multipart uploads under `staging/` expire after one day.
The `cupboard-publication-staging-reclaim` rule applies to `staging-v2/`:
completed objects expire after seven days and incomplete multipart uploads are
aborted after 48 hours. Deployment rejects unrelated overlapping rules if they
would reclaim new staging sooner. The rules operate independently of tenant
activity and application records.

Before commit, an authentic, unexpired push ID protects completed new staging
objects from tenant collection. After acceptance, the durable operation protects
its staging key until completion or its immutable recovery deadline. Collection
rechecks ownership under the admission gate before deleting an object. Unowned
objects require an expired or unverifiable lease and an object age of at least
15 minutes. The two namespaces share a bounded listing and deletion budget and
alternate which namespace is scanned first. Each namespace has its own resume
position. An empty pass makes two R2 list calls, one for each namespace; the
publication listing is scoped to the tenant. Tracked rows are read only when a
listing returns objects, and publication-operation queries run only for returned
`staging-v2/` keys. R2 lifecycle rules reclaim abandoned objects even after
offboarding.

A legacy push credential can write any key below `staging/<pushId>/`. A
publication credential also permits writes below
`staging-v2/<tenant>/<pushId>/`. A client can therefore leave objects that no
pending row tracks. Each tenant's garbage-collection pass reconciles these
orphan objects.

For legacy objects, collection requires an object age of more than 15 minutes,
no pending row and a push ID that verifies for the tenant. Legacy staging keys
do not include the tenant, but the push ID's HMAC covers the tenant, so one
tenant's pass never deletes another tenant's staged objects. An expired push ID
still verifies for this ownership check. Legacy collection skips keys in the
layouts of earlier releases, such as `staging/<name>.nar.zst` and
`staging/attestations/<id>`, because those keys do not start with
`staging/<pushId>/`. The lifecycle rule deletes those objects.

One pass lists at most six pages of 1,000 keys and deletes at most 1,000
objects. It stores the last key that it examined as its resume position, and the
next pass lists from the key after it. A pass that reaches the end of the prefix
clears the resume position, so the next pass starts again from the beginning.

The pass needs the tenant identity and `PUSH_ID_SIGNING_KEY` only when it checks
the push ID of an untracked, aged object. If either is missing when the scan
reaches such an object, the pass deletes nothing from the scan, keeps the stored
resume position and logs a warning. The rest of the garbage-collection pass
still completes.

Orphan staging reconciliation and the lifecycle rule also remove late writes
from upload requests that were already in progress when the cache was deleted.

### KV

There are two KV namespaces.

`TENANT_CACHE` records which tenants exist. Only the control Worker binds it. It
stores two things:

- a binary fuse filter of the slugs of live tenants, under the key
  `tenant-filter`;
- a marker for each tenant, under `tenant-member:<slug>`.

The filter and the markers let the control Worker turn away an unknown slug
before it creates a Durable Object for it. They can't admit a tenant, though.
The final decision always comes from reading D1. If KV fails, the control Worker
falls back to that D1 read rather than refusing the request.

Tenant creation, the hourly reconcile and the deploy's rebuild all write the
filter. KV has no conditional write, so a writer's put can replace a filter that
another writer built from a later read of D1, and drop a tenant that was just
created. KV also refuses, with a 429, a second write to one key within a second.
Each writer therefore reads the live tenants from D1 again after its put. If
that read finds a tenant that the put lacks, or the put or a read fails, the
writer waits and tries again from a fresh read, up to three attempts. The wait
is a random delay of 1 to 2 seconds before the second attempt and 2 to 4 seconds
before each later write, so it always keeps the writer's own writes a second or
more apart, and writers that collided do not retry in step. After the third
attempt the writer deletes the filter, with the same kind of wait before each of
up to two deletes, and admission then checks the marker of every slug.

If KV counts only accepted writes against its limit, a write that it refuses
with a 429 a second or more after the writer's last put shows that another
writer wrote the key after that put, and that writer checks its own put in the
same way. Cloudflare does not document whether refused writes count. If they do,
two writers can keep refusing each other's writes. The random waits make that
unlikely but do not exclude it. When every put and delete of a writer fails, the
filter can lack a new tenant until the next filter write. Tenant creation then
fails with `TENANT_MEMBERSHIP_UNPUBLISHED`, a 503 with the tenant and a retry
delay, because admission does not read the marker while the filter excludes the
tenant. The tenant's row and marker exist. The create is idempotent only for an
identical request, so repeating that request publishes the filter.
`cupboard tenant create` repeats it twice, after the delay that the response
gives, capped at 10 seconds. When the third request fails too, or a later
request fails in another way after this answer, the command exits with an error
that says the tenant exists, with the generic exit code. Running
`cupboard deploy` again publishes the filter for every tenant, because the
deploy rebuilds the membership.

Other colos can serve the previous filter for up to about 70 seconds after a
write: KV can serve a value up to 60 seconds old, and the Cache API keeps each
colo's copy for 10 seconds. The cron's read of the stored filter has the same
60-second cache, and KV has no read that bypasses it. If the cron reads a cached
filter that matches the live tenants while the stored filter is a stale put from
the last 60 seconds, the cron skips its write, and the stale filter stays until
the next filter write.

`CRON_STATE` records where each reaper's demote scan should resume: the NAR
reaper's under `reaper:demote-cursor`, and the attestation reaper's under
`reaper:cas-demote-cursor`.

## Scheduled and background work

The control Worker's cron trigger fires every hour (`0 * * * *`). It first
reconciles the tenant membership in KV. It then adds jobs to the
`cupboard-maintenance` queue. Each job is small and bounded, so a failure only
retries that one message, not the whole hourly run. If the reconcile fails, the
cron still adds the other jobs and then reports the failure.

The reconcile lists the `tenant-member:` keys, compares them with the live
tenants in D1, writes the markers that are missing and deletes the markers of
tenants that are no longer live. It does not rewrite a marker that exists, so a
tick with no change makes no KV write. The Workers Free plan allows 1,000 KV
writes a day, and the reconcile makes writes only for the changes that it finds.
The first step also writes the filter, but only when its bytes differ from the
stored filter.

[Cloudflare's KV limits][kv-limits] allow 1,000 operations in one Worker
invocation on both the Free and the Paid plan. That is lower than the Paid
plan's allowance of subrequests, so the KV limit sets the size of a step on
every plan. A step lists a page of up to 1,000 markers. When the listing cursor
leads to pages that have nothing after the step's position, the step lists up to
100 more pages. Each extra listing counts against the budget of the step, which
makes at most 900 writes, deletes and extra listings together. That leaves a
reserve of 100 operations, which covers the first listing and the first step's
filter: one read, up to three puts and up to two deletes. A filter write that
needs a retry also waits before each retry, under 14 seconds in all. A tick with
no change makes one listing for each 1,000 markers, and each listing after the
first runs in its own queued step. When markers or live tenants remain after a
step, the step adds a `membership-refresh` job that contains the position to
continue from. That job runs the next step and adds the next job.

`POST /control/membership/rebuild` writes one page for each request that has a
`page` and returns a `cursor` while more tenants remain. `cupboard deploy`
follows the cursor until every marker is written, and fails if a page fails. A
request without a `page` is the legacy shape of a released CLI. It writes every
marker in one invocation, so it fails when the deployment has more live tenants
than the KV limit allows.

[kv-limits]: https://developers.cloudflare.com/kv/platform/limits/

These are the jobs that the cron trigger adds:

- `cache-catalogue-migration`, for up to 100 tenants whose cache catalogue
  hasn't been migrated yet.
- `tenant-maintenance`, for up to 100 active tenants that are due, oldest first.
  Each job runs the tenant's garbage collection, its verification pass, and the
  retirement of old access-token keys. Garbage collection scans a cache only
  when triggers have recorded a write that can change which paths the scan
  keeps, or a root or grace deadline has passed. It also waits
  `CUPBOARD_GC_MIN_SCAN_INTERVAL_SECONDS` (six hours by default) after the
  cache's previous scan. A pass still deletes the close events of a cache that
  it does not scan once nothing needs them, and stops visiting a deleted cache
  once it has no narinfo, root, grace row, close event or pending upload and no
  change to scan. See `do/garbage-collection-inputs.ts`.
- `offboard`, for up to 10 tenants that are being removed. Each job deletes the
  tenant's rows and objects.
- `blob-reaper` and `cas-reaper`. These delete NAR and attestation objects that
  have had no references for a grace period.
- `blob-demote` and `cas-demote`. These look for shared objects that have gone
  missing.
- `control-key-retirement`, which retires control-plane keys that are due for
  retirement.
- `local-step`, for the tenants that haven't yet reached the data-migration step
  that the deployed build needs, and whose objects are stalled or haven't been
  woken. Each job lists up to 20 tenants. See [Local steps](#local-steps).
  Earlier builds added a `local-step-sweep` job; the consumer acknowledges one
  without doing anything.

A tenant's Durable Object can also add a job. When a commit leaves bytes waiting
to be verified, the object adds a `tenant-verify` job.

The object also stores a backstop deadline whenever it requests verification: 60
seconds ahead, or an earlier deadline that is already stored and still in the
future. When the deadline passes and uploads still wait for verification, the
object's alarm completes the ones that need no decoding and adds another
`tenant-verify` job. If an upload becomes claimable only later, because of a
retry time or an unexpired claim, the alarm moves the deadline to the earliest
such time. Otherwise it deletes the deadline. Uploads whose commits are running
do not count, so the deadline can be deleted while such an upload waits; its
commit requests verification when it defers and sets the deadline when it fails.

The object records in memory which uploads have a commit running in it, and no
verification pass claims those uploads. A reset or move of the object discards
the record together with the commits. When the runtime cuts a commit off,
verification can therefore claim its upload at once. A commit that defers stops
excluding its upload before it requests verification. When a new instance starts
with uploads marked `committing` and no backstop deadline stored, it stores a
deadline for the time when the first claimable upload becomes ready, and the
alarm then requests verification. When no upload is claimable, it stores no
deadline. When a commit fails and leaves its upload waiting for a verdict, the
commit sets the backstop deadline.

The control Worker consumes the queue one message at a time, with up to four
consumers running at once. A message that fails is retried after 60 seconds, up
to three times. After the third retry, it goes to the dead-letter queue,
`cupboard-maintenance-dlq`. cupboard doesn't read the dead-letter queue. The
next hourly run adds fresh jobs instead.

### The subrequest allowance

Each invocation of a Worker can make a limited number of calls to D1, R2 and
Cloudflare's other services. The [Workers limits] list 1,000 on the Free plan
and 10,000 on the Paid plan. D1 and R2 binding calls count against the same
allowance, and one `D1Database.batch()` counts as one call however many
statements it contains. cupboard counts its own D1 and R2 calls against the
allowance in `CUPBOARD_SUBREQUESTS_PER_INVOCATION`, and keeps 100 calls in
reserve for work that it doesn't count (`subrequestSafetyReserve` in
`packages/protocol/src/platform.ts`).

The [D1 limits] page still lists 50 queries per invocation on Free and 1,000 on
Paid. Those figures conflict with the Workers limits, and with a test on the
Paid plan in which 10,000 D1 calls completed and the 10,001st failed. The Free
allowance hasn't been checked against a hosted Worker. cupboard uses the Workers
limits for both plans.

Chunked upload negotiation and preview count every forwarded Durable Object
page. The request limit reserves four D1 calls for admission, including a retry
of each read when catalogue migration requires a second read. This keeps the
advertised limit stable across those admission paths. Before forwarding the
first page, the Worker reserves the maximum number of sends, including adaptive
splits from 400 paths down to the 100-path direct bound. A page at that bound
reserves one canonical NAR probe and seven repair calls per path, with another
100 calls for fixed work beyond the usual reserve. The Worker returns
`UPLOAD_REQUEST_LIMIT_EXCEEDED` with HTTP 413 and `data.maxPaths` when the
complete request cannot fit. The refusal precedes all negotiation pages and has
no `Retry-After` header. A service or provider refusal retains its own status
and retry metadata.

Upload responses advertise the request limit in `x-cupboard-upload-max-paths`.
The CLI starts with a 100-path page for compatibility with older servers, then
uses the advertised limit for each remaining page. The schema still accepts
100,000 paths, but admission can impose a lower limit for the current Worker
invocation. The Free allowance permits 51,200 paths per request; the Paid
allowance permits the schema maximum. A caller can split a larger closure into
separate requests.

`POST /uploads/confirm` accepts 1,000 store-path hashes, but the tenant object
checks only as many as its remaining calls allow. It reads the blob states from
D1 once and keeps two calls for the maintenance reconcile after it. It checks
the paths in request order, in groups. Each group makes two D1 calls. For each
path, it heads the narinfo object and at most one NAR, and a repair of the
narinfo object can take up to eight more calls. A group is as large as the
remaining calls afford at that worst case of ten calls a path. It therefore
always finishes, and the calls that it does not spend go to the next group.
Because each group reads D1 again, a path that is recommitted while an earlier
group runs is checked against its current row. When demotion deletes a path's
narinfo object while the tenant object checks the path, the path is not
confirmed. The tenant object detects the deletion with the in-memory record
described below for `POST /uploads/confirm-present`. The response answers the
paths that the groups covered, as a prefix of the request. Without repairs, that
is up to 425 paths on the Free plan and all 1,000 on the Paid plan. A page that
needs many repairs takes about as many requests as its cost divided by the
slice. When fewer than 15 calls remain, too few for one path at its worst case,
the tenant object answers 503 with `Retry-After: 1`. The response advertises the
limit for the whole slice in `x-cupboard-upload-max-paths`. `cupboard confirm`
starts with 425-path requests, then uses the advertised limit, and sends the
paths that an answer left out in its next request.

Both Wrangler configurations leave `limits.subrequests` unset, so Cloudflare
applies the account's plan limit. The allowance doesn't extend the tenant
object's critical-section deadline.

[Workers limits]: https://developers.cloudflare.com/workers/platform/limits/
[D1 limits]: https://developers.cloudflare.com/d1/platform/limits/

### Cache purges

When a change makes a cached public response wrong, the tenant object queues a
purge of the response's cache tags in its `cache_purge_continuation` table. Each
alarm sends one request through `CachedTenantReads.purgeTags`, which returns the
Cache API's result. The request contains the tags of the first queued rows, as
many rows as fit in Cloudflare's limit of 100 tags for one request, so a burst
of small changes costs one request for each 100 tags. The object deletes exactly
the rows of the request after it succeeds. A row queued while the request is in
flight therefore remains queued, and a crash between the request and the delete
sends the same tags again.

Each row has a priority. An explicit deletion queues its narinfo and NAR purges
as urgent, also when a later flush completes it. Every other change, such as
garbage collection, queues routine rows. The queue takes urgent rows before
routine ones, and the oldest first within each priority. A request contains rows
of one priority only, so a routine row cannot make an urgent request fail. A
`cupboard delete` therefore does not wait behind routine purges, although it
still waits for the rate limit.

Every cacheable response has two tags: one for its narinfo or NAR in its cache,
and `cache:<tenant>:<cache>`, which every response of the cache has. The
transaction that removes a cache queues one urgent purge of the second tag. The
teardown passes queue no purge for a removed cache, however many paths they
retire. The removal has already advanced the cache's generation, which is part
of the Workers Cache key, so no later read can receive a response that was
stored before the removal. That includes responses that an earlier release
stored without the cache's tag. The purge evicts the stored responses before
they expire.

A row is dropped when the responses that it covers have expired, one hour after
it was queued for narinfos and one year for NARs and removed caches. A
signing-key rotation queues its own rows, and the backfill maintenance pass
purges them. Those rows remain until their purge succeeds. A backfill pass sends
one request of up to 100 tags. The request takes the entries of several backfill
rows, in the order that the following paragraphs describe, so the rows of 32
entries that staging writes share one request. The pass records the entries of
each row as soon as the request succeeds and removes them from the row, so a
retry after a refusal sends only the tags that no request has purged.

The backfill requests of all tenants in one deployment share one pace. The
`backfill_purge_pace` table in `CUPBOARD_DB` has one row, and its `next_at` is
the earliest time of the next backfill request in the deployment. A tenant
object claims a request with one conditional write that sets `next_at` to the
current time plus 24 seconds, and it publishes and sends the request only if the
write succeeded. A tenant that loses the claim waits until the `next_at` that it
reads. It keeps that time under the storage key `cache-purge:backfill-pace`, so
the alarm leaves the backfill out without a D1 call. A pass that waits for the
pace is an ordinary scheduled wait and does not count as a stall.

Claims are at least one interval apart. A pass publishes the page after it
claims and before it sends the request, so the requests of two tenants can be
closer than the interval when a publication is slow, although the rate over time
stays one request for each interval. A failed publication or a failed request
still uses its claim.

The backfill separates two kinds of failure. A failure of an entry is a narinfo
that cannot be built or rendered from its stored fields, for example because one
of them is malformed, or a narinfo whose cache is missing from the cache
registry. The pass detects it before any write for that entry, publishes the
other entries of the page, purges their tags, records them as signed, and moves
the failed entries of each row to a new row. Such a narinfo therefore stays out
of the requests of the other narinfos. A run of such narinfos that is longer
than a page moves to rows with failures one page at a time, and staging
continues behind it. The new row's `last_error` gives the store path hash and
the defect, such as the field that does not render, and
`cupboard key status --debug` shows the most recent one.

Every other failure is a failure of the whole attempt: a D1 read or an R2 write
that fails for any entry, a deadline that expires during publication, or a purge
request that fails. The pass records no entry as signed and moves no entry, so
the rows keep their entries, their failure counts and their order. The objects
of the entries that it wrote before the failure are written again by the next
attempt. A transient failure of one write therefore moves no entry, but it
delays the page by at least 30 seconds: the failed pass reports a stall, and the
maintenance scheduler does not run it again for 30 seconds. The retry also waits
for the backfill's wait and for the pace interval. The row that started the page
records the error in `last_attempt_at` and `last_error`, and the key's backfill
reports it. A rate-limit refusal sets the wait that the queue shares. Any other
failure of a whole attempt sets the backfill's own wait under the storage key
`cache-purge:backfill-retry`, which grows with each consecutive failure of this
kind as the queue's retry times do. A purge request that succeeds clears it, and
so do the end of the backfill, the abort of a rotation and the start of a
rotation. A turn of the rows with failures that publishes nothing leaves it in
place. During an outage, the rows without a failure therefore keep their order
and are sent once the wait ends.

A backfill row's `priority` is 1, or 2 when it has a failure, so the index lists
the rows without a failure first, and the rows with failures after them, each
oldest first. Each failure writes the failed entries to a new row, so of the
rows with a failure, the oldest failed least recently. Each pass sends the rows
with failures when the tenant's turn has come, and otherwise the rows without a
failure. A turn comes when the tenant has sent no request for rows with failures
in the last 5 minutes. A turn sends at most 100 entries, so an entry waits one
turn for every 100 entries with failures ahead of it. The rows with failures
therefore take their turns least recently failed first, a row that always fails
goes to the back after each attempt, and one tenant's rows with failures use at
most one slot of the deployment's pace every 5 minutes, however many of them
there are. At the default interval of 24 seconds, that is one slot in 12.5.

Backfill rows never expire, so the pass bounds the failures of an entry instead.
Its third failure sets it aside: the pass clears the narinfo's
`pending_signature_generation` and writes a row to
`backfill_unpublishable_narinfo` with the target generation, the narinfo's
generation and the defect. The second attempt comes at the tenant's next turn,
which is usually the next pass, and the third comes a turn later, so an entry is
set aside about 5 minutes after its first failure. An entry failure repeats
until the stored rows change. The bound ends the retries, and the next rotation
tries the narinfo again.

Before it publishes an entry from a row with failures, the pass signs the
narinfo row with every signing key over the row's current fingerprint, and
writes the signatures if they changed. A narinfo that failed to stage still has
its old signatures, and a repair of a row between attempts changes its
fingerprint. Staging signed the entries of the other rows over the fingerprint
that it read, so the pass publishes them without signing them again. An entry is
recorded as signed only after its narinfo object has been written with the
signatures of the row. When the blob row of an entry is missing, the pass cannot
write the object, so the entry fails with the defect `blobState` and is set
aside at its third failure.

Staging, the remaining count and the coverage check of retirement leave out a
narinfo that has a set-aside row for the target generation or a later one, and
for the narinfo's current generation. The backfill therefore completes without
it, and the outgoing key can be retired. A re-commit of the path writes a new
generation that every signing key signs, so the set-aside row no longer matches.
The next rotation has a new target generation, so its backfill tries the narinfo
again. When that backfill completes, it has signed each narinfo that an earlier
backfill set aside or set it aside again, so it deletes the set-aside rows of
earlier generations. An abort deletes the set-aside rows of its generation, and
so does the deletion of the key of that generation.

The key list reports the set-aside narinfos that still lack the signature in
`unpublishable`: their number, and the first 100 by store path with the cache
and the defect. The field is present only when there is at least one.
`cupboard key status` lists them and says which defects a new push of the path
can fix: those in the tenant's narinfo row, but not those in the shared blob row
or a missing cache identity. Each key's entry gives, in `unpublishableSigned`,
the number of set-aside narinfos whose published narinfo has that key's
signature, counting each narinfo once. A narinfo was last published at its
signature generation, so only keys of that generation or earlier count. Staging
writes the incoming key's signature into the row before publication, so the
stored signatures alone would also credit that key. `cupboard key retire` gives
the retiring key's number. Reads serve the R2 object whose commit metadata
matches the D1 edge, and they do not compare its signature generation, so a
set-aside narinfo is still served with the signatures that the object had before
the rotation. Once a client no longer trusts the outgoing key, Nix ignores that
narinfo.

Staging parses each narinfo's references and signatures to re-sign it. A narinfo
whose stored references or signatures do not parse, or whose store path or
fingerprint is invalid, is an entry failure: staging marks it as pending, keeps
its signatures, and writes its entry to a row with failures, so the other
narinfos of the batch are staged. Its first failure counts towards the bound
above. An entry's purge tag contains its cache's scope, so staging sets a
narinfo whose cache is missing from the cache registry aside at once, without
queueing an entry. Staging counts only the rows without a failure when it
decides how many rows to queue, so the rows with failures do not reduce the size
of the requests. A pass stages at most four batches, so a run of narinfos that
all fail is staged over several passes. While narinfos remain to be staged and
fewer than four rows without a failure are queued, the next pass is due at once.
Staging runs after every pass except one that waits after a failure, or that
ends with a failure of the whole attempt or of the claim. A failure that refuses
every request therefore stages nothing more, and staging continues while only
entries fail. While a row has a failure, the key's backfill reports `retrying`
with the failure that the backfill recorded most recently. That failure can
belong to a row that has since succeeded, while another row's failure keeps the
state at `retrying`.

The interval is twice the 12 seconds that the account's bucket needs to refill
one token, so the backfills of one deployment use at most half of the refill,
which is 2.5 requests a minute. The bucket belongs to the account, and each
deployment in an account has its own row. Several deployments in one account
therefore add up: two deployments use the whole refill. The queue never reads or
writes the row, so an explicit deletion or a read revocation does not wait for
the backfill.

A change to a private cache queues no purge. The control Worker serves private
reads itself with `Cache-Control: no-store`, so Workers Cache stores none of
them. The queue reads the cache's access from the tenant object's storage when
it queues the tags, not from the caller's copy of the cache, which can be older
than a change of access. Rows queued while the cache was public remain queued
after it becomes private, and the queue still sends them. The responses that
Workers Cache stored while the cache was public can't be served after the change
in any case: the cache's read revision is part of the Workers Cache key, and
every change of access advances it.

Workers Cache applies the Free plan's [purge rate limit] on every plan: a token
bucket for the whole account that refills at 5 requests a minute and has a
capacity of 25. A rate-limit refusal (error 1134 or 971) on the queue or the
backfill therefore delays both. The object records one wait under the storage
key `cache-purge:rate-limit`, with the number of consecutive refusals, and
neither the queue nor the backfill sends a purge before that time, even when
other work wakes the object. The alarm is armed for it. A success on either path
clears the wait, and so does the expiry of the last queued row. A refusal more
than 5 minutes after the previous wait ended starts a new count. Any other
failure delays only the queue or the backfill, whichever sent the request. The
backfill's own wait is described above. In the queue, the first row of the
request records its own retry time in `next_attempt_at` and its consecutive
failures in `failed_attempts`. An urgent row queued during that wait becomes the
first row, and it is sent without waiting for the routine row's retry time. A
row with a recorded failure count, including a count that it took over from an
expired row, is sent alone: it joins no other row's request, and no other row
joins its request. A row whose purge keeps failing therefore cannot make another
row's request fail, and another row cannot keep its retries failing. While such
a row waits for its retry time at the head of the queue, the rows of its
priority behind it wait too, because each alarm starts from the first row.

A wait starts at 60 seconds after a rate-limit refusal and at 12 seconds after
any other failure. It doubles with each further failure of the same kind, up to
5 minutes, and a random jitter shortens it by up to half. The backfill runs as a
maintenance pass, and a failed pass reports a stall, so the scheduler does not
run it again for 30 seconds. The backfill therefore retries no sooner than 30
seconds after a failure. A queued row that expires while it waits passes its
retry time and failure count to the next row, so the expiry does not cause an
immediate purge (`do/cache-purge-backoff.ts`, `do/cache-purge-queue-service.ts`
and `do/cache-purge-retry.ts`).

[purge rate limit]:
  https://developers.cloudflare.com/workers/cache/limitations/#purge-rate-limits

## How requests flow

### Reading a narinfo or a NAR

When Nix asks a cache for a narinfo or a NAR, the request goes through these
steps:

1. The control Worker parses `/t/<tenant>/[cache/<name>/]...` from the raw path.
   It refuses a tenant slug or cache name that's percent-encoded.
2. It checks that the tenant exists. First it checks the membership filter and
   the KV marker. Then it reads the tenant's row and the addressed cache's
   lifecycle from D1 in one batch. An unknown tenant gets a 404. So does a read
   from a tenant that isn't active. A read from a deleted cache gets a 404 after
   authentication.
3. If the cache is private, the control Worker authenticates the request. For an
   access token, it calls the tenant's Durable Object to verify the JWT, and the
   object returns the token's grants. For an access key, it uses the key's
   grants from its isolate's key cache, or asks the object to verify the key on
   a miss. The control Worker then checks that the grants include
   `cache:content-read` for the addressed cache, using the same authoriser as
   the admin API, and serves the read itself, with `Cache-Control: no-store`.
4. If the cache is public, the control Worker does not verify a credential. The
   cache's public grants allow every read, and a credential's grants only add to
   them, so a credential cannot change the response. A credential that fails
   verification gets the same response as an anonymous request. The control
   Worker passes every public read, with or without a credential, to
   `CachedTenantReads` through the service binding. The request includes the
   cache generation and read revision that admission found. `CachedTenantReads`
   serves the read through the Workers Cache, and tags each response so that a
   purge can cover exactly that narinfo or NAR, or every response of the cache.
   A GET for a range of a NAR that starts after byte 0 is the exception: the
   control Worker serves it from R2, as described below.
5. A narinfo is the R2 object at the tenant's narinfo key. An origin read checks
   the committed reference in D1 for both public and authenticated caches before
   fetching the object from R2. The check excludes references revoked by path
   deletion and objects from a different commit.
6. For a NAR, the Worker checks that there's a `blob_ref` reference from the
   addressed cache to that hash, at the cache's current generation and access
   mode. It then streams the NAR object from R2. The request path contains the
   incarnation, so the key is `nar/<hash>.<n>.nar.zst`, or `nar/<hash>.nar.zst`
   for incarnation 1. If the cache doesn't refer to the NAR, the response is the
   same 404 as for a NAR that doesn't exist.

Public NARs are cached for a year, marked as immutable. Public narinfos are
cached for an hour, with `must-revalidate`.

NAR responses send `Accept-Ranges: bytes`. When the origin serves a GET with a
single byte range, it answers with a 206 and `Content-Range`. The origin is the
control Worker for private caches, reuse views and resumed public downloads, and
the tenant Worker for other public reads. Nix sends such a range to resume an
interrupted download. An unsatisfiable range receives a 416 with
`Content-Range: bytes */<size>` and `Cache-Control: no-store`. The response is
the whole NAR when the request has several ranges or a malformed `Range` header.
RFC 9110 permits a server to ignore `Range` in both cases. It requires the whole
NAR when an `If-Range` doesn't match the ETag. A HEAD request ignores `Range`.

An open-ended range that starts exactly at the end of the NAR, such as
`bytes=<size>-`, also receives the whole NAR. Nix sends that range when a
transfer fails after its last byte has arrived. libcurl then completes the
download on a full 200 whose `Content-Length` equals the resume offset, but Nix
2.34 fails it on a 416. A bounded range that starts at the end receives a 416.

The control Worker sends a public range that starts at byte 0, and a suffix
range, through Workers Cache to the tenant Worker. The answer depends on the
cache:

- On a miss, Workers Cache passes the request to the tenant Worker, which
  answers with a 206. Workers Cache does not store a 206.
- On a hit, Workers Cache can return the whole stored 200. A deployment did this
  for every ranged request sent to it through the service binding.
- On a hit, Workers Cache can also slice the stored response into a 206, as the
  Cloudflare documentation describes.

Each of these answers is correct for such a range. The `bytes=0-0` probe that
released CLIs send for `requirePublicNar` accepts both the whole 200 and the
one-byte 206.

A resumed download always requests a range that starts after byte 0, and libcurl
fails the resume on a whole 200 unless its `Content-Length` equals the resume
offset. The control Worker therefore serves such a range from a public cache
itself, from R2, after the same reference check. An error from that path is
`no-store`, as it is from the tenant Worker. These ranges are not cached, so
every request in a resumed or segmented public download costs a D1 reference
query, an R2 `head` call and a ranged R2 `get`.

When the control Worker relays a full NAR response from Workers Cache, it adds
`Accept-Ranges: bytes` if the response lacks it. Responses stored by an earlier
release lack the header and stay fresh for a year.

#### Deadlines for small response bodies

A narinfo read, and the tenant object's read of an attestation list or bundle,
has a deadline of 20 seconds (`readRequestBudgetMs` in `policy/streaming.ts`).
The control Worker starts one for every narinfo read of a default or named cache
before admission, so admission's waits share it: the Cache API, KV and D1 reads,
a migration of the tenant's cache catalogue, and the check of a read token. When
the deadline passes during admission, the read returns a retryable 503. For a
public cache, the control Worker's call to the tenant Worker has a deadline for
the response headers only, described in
[Deadlines for forwarded requests](#deadlines-for-forwarded-requests). The
narinfo handler in the tenant Worker starts a deadline of its own, and that
deadline ends a stalled body. The tenant object starts one for GET requests for
an attestation list or bundle; the attestation write procedures, which have the
same path prefixes, keep their own budgets. The handler's D1 reads, its R2
`get()` and the response body share the deadline, so a `get()` that returns
quickly leaves the body the rest. The deadline is ten seconds shorter than the
CLI's 30-second attempt deadline. Workers Cache joins concurrent requests for
one URL to a single fill, so a stalled fill must end before a client's retry can
join it.

The design accepts two limits. The body receives only what the reads before it
left, so a D1 read or `get()` that is slow but finishes in time leaves the body
little time, and a healthy narinfo can then end early. When less than a second
would remain for the body (`minimumBodyBudgetMs`), the server does not start it
and returns the retryable 503 of a timed-out read before it sends any headers.
For a public cache, the ten-second margin also assumes a quick admission. The
tenant Worker's deadline starts only when the control Worker forwards the read,
so an admission that is slow but finishes in time can still let a client's retry
join a stalled fill.

A migration of the tenant's cache catalogue during a read's admission must also
finish within the read's deadline. When it does not, the read returns 503, but
the migration continues in the tenant object. The object runs one migration at a
time: `initialise` keeps the promise of the running migration, and a later call,
such as the next read's, waits for that promise and does not start another. Each
call migrates a bounded amount, and the object's alarm continues a migration
that needs more. Until the migration finishes, reads of that tenant can
return 503.

The body is piped natively into a `FixedLengthStream` (`http/bounded-body.ts`),
so no JavaScript runs for each chunk. When the deadline passes, the server
aborts the stream. The status and headers have already been sent, so the client
receives a body shorter than its `Content-Length`. Workers Cache does not store
a body that ended early, and the requests that it joined to the fill fail with
it, so the next request starts a new fill. Nix retries a transfer that ends
early, and so do the CLI's probes. `cupboard attest verify` reads a successful
response body outside its retry loop, so a truncated body fails that command.

The control Worker also starts the deadline for each `path-info` and
`attestation-info` probe of a default or named cache, before admission as for a
narinfo read. A probe parses the narinfos or attestation lists that it reads
from R2, so it reads each body into memory, through the same bounded pipe. The
probe's D1 reads, its `get()` calls and every body that it reads share the
deadline. A body that misses the deadline fails the whole probe with a
retryable 503. For a public cache, `path-info` reads each narinfo through
Workers Cache, and the narinfo deadline in the tenant Worker bounds that body.
The tenant object answers the `path-info` probe of a reuse view without a read
deadline.

The pipe is passed to `waitUntil`. A client that disconnects while bytes are
flowing ends the pipe at its next write, but while the source is stalled the
pipe notices nothing until its deadline. A scratch deployment showed that,
without `waitUntil`, the runtime cancels the invocation at the disconnect, so
the deadline and its record never happen. The tenant object also passes its
pipes to `waitUntil`, which has no effect in a Durable Object. A HEAD response
keeps the stored body unbounded, because Hono discards it.

The server logs one warning, `response body deadline passed`, for each body that
misses its deadline. Any other early end of a body that a client receives logs
`response body ended early` at the error level, with the object, the declared
length and the response's status. A probe that reads a body itself receives the
failure, and its own response records it. After a native pipe fails, a probe in
the test pool found both streams in the same state whichever side had failed,
and the scratch deployment found that a client disconnect rejects the pipe with
a generic `Network connection lost.` error. The record therefore does not tell a
failed source from a disconnected client. The Workers do not write invocation
logs, so this record is the only trace of a failed source.

A bounded response declares its length in `Content-Length` and includes
`no-transform` in `Cache-Control`. A client can detect a body that ended early
only against the declared length, and Cloudflare drops `Content-Length` from a
response that it compresses for the client.

Requests below a tenant URL without a read deadline, such as NAR reads, reads of
an attestation list or bundle, requests to a reuse view and writes, still have a
deadline for admission. The admission middleware starts a budget of 20 seconds
(`readRequestBudgetMs`), and admission (`admitTenant` in
`control/tenant-membership.ts`) runs within it. A read of a private cache then
checks its credential within what admission left of the same budget, so
admission and the check of a read token together end before the CLI's 30-second
attempt. When the budget runs out, the request returns a retryable 503. The
budget bounds only these two steps and the forwarded reads described below. The
route's other work, such as a NAR body or the D1 status read after a reuse
view's `path-info` answer, does not observe it. The tenant object's own deadline
for an attestation list or bundle starts only when the request arrives, so an
admission that is slow but finishes in time delays the end of a stalled body.

#### Deadlines for forwarded requests

Every `fetch` that a Worker sends to the tenant object has a deadline for the
response headers. `boundedWorkerEnv` in `do/bounded-io.ts` wraps the
`CUPBOARD_DO` binding, so a new route cannot forward a request without one. The
deadline ends when the headers arrive. It does not cover a streamed body, such
as a reuse view's NAR, or a WebSocket after the upgrade.

A deadline goes only where the server bounds the work in time, because a fixed
deadline on work that grows with the request could end a healthy request. Every
tenant procedure in `@cupboard/protocol/contract` therefore declares a
`workBound`. `time` means that the object makes a fixed number of calls with
capped durations. `size` means that only the size of the page or the number of
rows bounds the work. A test in the protocol package lists the classification of
every procedure, so a new procedure without one, or a renamed procedure, fails
it. A raw read outside the contract states its deadline where the route forwards
the request, through the required argument of `forwardRead` in
`routing/tenant-forward.ts`: `admission-budget` only when the capped worst case
of the object's work fits within the 20-second read budget, and `none`
otherwise.

- A replay-safe read whose capped worst case fits within the read budget waits
  only for what admission left of that budget: `nix-cache-info`, the public key
  (at most one D1 read), the JWKS and discovery documents, and attestation lists
  and bundles (the object's own 20-second read deadline). Admission, the check
  of a read token and the object's answer together then end before the CLI's
  30-second attempt. A read that misses the deadline returns the retryable 503
  of a timed-out storage call. When admission has used the whole budget, the
  Worker returns that 503 without forwarding the read. The tenant Worker has no
  admission budget, so each read that it forwards, a public attestation bundle
  or the discovery document, starts a read deadline of 20 seconds of its own.
  The current control Worker does not send these reads to the tenant Worker. An
  earlier one can, during a deployment.
- A write or admin request with work bounded in time has
  `tenantOperationBudgetMs`, 110 seconds: token exchange and revocation, the
  commit WebSocket upgrade, and the tenant procedures with the `workBound` of
  `time`. The slowest of them take about 70 seconds in the worst case. Closing a
  cache or rotating an auth key runs one critical section of 25 seconds, then
  the maintenance reconcile, whose three D1 calls are capped at 15 seconds each.
  A token exchange fetches issuer metadata and keys with timeouts of 15 seconds
  and twice 5 seconds, then runs the same reconcile. The 40-second margin covers
  waiting behind one critical section of another request. A request that waits
  behind a longer queue of critical sections can miss the deadline while the
  object is healthy. A request that misses the deadline returns 504 without
  `Retry-After`, because the object can still complete it. The CLI retries a 504
  only for a procedure that the contract marks replay-safe.
- A request has no deadline when its work grows with the request, or when the
  capped worst case of a read exceeds the read budget. Middleware derives the
  size-bound procedures from the contract (`routing/size-bound-routes.ts`) and
  runs them within `withoutForwardDeadline`. Of the read probes, the
  `missing-paths` probes of a cache and of a reuse view and a reuse view's
  `path-info` probe grow with the request. Every other reuse-view read can
  exceed the budget: a private view's guard reads D1 with one retry, up to 30
  seconds, and a narinfo can need three rounds of R2 heads for its candidates.
  The lists of sessions, reuse views, OIDC trust rules and policies are not
  paged. The other procedures call R2 or D1 for each path or bundle of a page,
  in rounds of calls of at most 15 seconds each, so their worst case grows with
  the page: upload previews, negotiation, planning and confirmation, a `check`
  page, the root procedures that set targets or list them, attestation
  negotiation and attachment, and the collection and verification passes.
  Dependency status calls neither, but the rows that it reads grow with the page
  and with the number of caches in the tenant. A deep `check` page also reads
  each NAR whole, and nothing bounds the time of that read.

When a deadline passes, the Worker logs `tenant object response deadline passed`
with the request class (`kind`) and `deadlineMs`, and aborts the request's
signal. The runtime then cancels the subrequest and rejects the pending fetch,
so the Worker never receives an answer that the object sends later. The object
can still complete the request. A response that arrives in the short interval
between the deadline and the abort is dropped unread, and the runtime releases
it when the invocation ends. The deadlines start and wait on the `DeadlineClock`
that `controlWorker` and `cachedTenantReadFetch` receive, which tests replace to
decide when a deadline passes.

The control Worker sends public narinfo and NAR reads, and the narinfo reads of
a public cache's `path-info` probe, to the tenant Worker over the
`CUPBOARD_TENANT` service binding. `boundedWorkerEnv` wraps that binding too, so
every `fetch` on it has a deadline for the response headers. The route chooses
the read and its deadline through the required argument of `cachedTenantRead`,
and the wrapper refuses a fetch that does not specify them, without sending it.
The deadlines are in `policy/streaming.ts`:

- A narinfo GET (`narinfo`) gets what admission left of the 20-second read
  budget, like the reads that the Worker forwards to the tenant object. The read
  then ends within the CLI's 30-second attempt. The tenant Worker's own narinfo
  deadline of 20 seconds starts later, when the read arrives, so the control
  Worker's deadline usually passes first.
- Each narinfo read of a public `path-info` probe (`path-info-narinfo`) gets
  what remains of the same 20-second read deadline. The probe reads up to 32
  narinfos in sequential rounds of six, and the rounds share that deadline with
  the probe's own D1 reads, because the probe's route deadline already bounds
  the whole probe.
- A NAR read (`nar`) gets the tenant Worker's NAR budget,
  `tenantWorkerNarBudgetMs` (60 seconds), plus a 10-second margin for the
  dispatch over the binding and the Workers Cache lookup
  (`tenantNarReadBudgetMs`). The tenant Worker runs its work for a public NAR,
  up to the response headers, within that budget: the D1 read of the NAR's
  references and each R2 call get at most what remains of it. A call after the
  budget has passed fails, the tenant Worker returns the retryable 503 of a
  timed-out read, and it logs `tenant Worker NAR budget passed` with `budgetMs`.
  Nix has no 30-second attempt, so these deadlines do not need to fit one.

When the control Worker's deadline passes, the read returns the retryable 503 of
a timed-out read, and the control Worker logs
`tenant Worker response deadline passed` with the read as `kind` (`narinfo`,
`path-info-narinfo` or `nar`) and `deadlineMs`. The control Worker's deadline
and the tenant Worker's NAR budget run on a `DeadlineClock`: the control
Worker's on the clock that `controlWorker` receives, and the tenant Worker's on
the clock that `cachedTenantReadFetch` receives. The wrapper changes only
`fetch` and leaves the binding's other members unchanged.

The server does not bound NAR bodies, and neither the control Worker's deadline
nor the tenant Worker's NAR budget covers them. Nix ends a transfer that
receives no data for 300 seconds and retries it. When it has already received
bytes, it resumes with `Range`, and the control Worker serves a range after byte
0 from R2, not through Workers Cache.

A Workers Cache fill for a public NAR is the tenant Worker's own read. When one
of its storage calls stalls, the tenant Worker's NAR budget ends the fill with a
`no-store` 503, and the requests that joined the fill fail with it. A fill that
is stuck before the tenant Worker starts its calls, in the dispatch or the cache
layer, stays stuck. A request that joins it ends at the control Worker's NAR
deadline with a retryable 503, and a retry that arrives while the fill is still
stuck joins it again. A fill that has sent its headers and then stalls before
the first byte of the body is a known gap: Nix retries it with a plain GET,
which can join the same stuck fill again, up to Nix's `download-attempts`.

Public narinfo and NAR reads do not wake the tenant's Durable Object.
Token-authenticated private reads call the object once per HTTP request; the NAR
stream stays on the control Worker. A private read with an access key calls the
object only when the control Worker's isolate has not verified that key in the
last five minutes. These reads also use the object: `nix-cache-info`, the public
key, attestations, availability queries, and reuse views.

The key cache is in the isolate's memory, keyed by tenant and key id, and keeps
at most 1,000 keys. Each entry has the hash of the key's secret, its grants and
its expiry. An entry lasts five minutes, or until the key expires if that is
sooner, so deleting a key or disabling its trust rule takes effect on the read
routes within five minutes. Every hit compares the hash of the presented secret
with the stored hash, so a cached key never admits a wrong secret. The cache
stores only verified keys. Someone who knows a key's id but not its secret could
otherwise store a refusal under that id and lock out the key's holder.

A private reuse view accepts an access token or access key with
`view:content-read` for that view. A view grant does not authorise direct reads
from the view's source caches. Content-read grants cannot select a root, and
publication grants do not imply content-read permission. The existing
`cache:read` operation authorises cache metadata through the admin API.

Nix sends a credential through HTTP Basic authentication. A password that starts
with `cupboard_ak_` is an access key, and a password of the form
`cupboard-access+jwt:<token>` is an access token. For either, the control Worker
ignores the user name. Any other password presents no credential, so the request
has only the resource's public grants. Every route except the OAuth endpoints
also accepts either kind of credential through Bearer authentication, without
the `cupboard-access+jwt:` prefix, and the admin API, uploads and the commit
WebSocket accept the same Basic passwords as the read routes. At the OAuth
endpoints, HTTP Basic authenticates the OAuth client. The server reads the
credential only when the resource's public grants do not already allow the
request. The Fetch API joins repeated headers with a comma, which neither form
of credential contains, so a request whose credential the server reads gets
status 400 when its `Authorization` header has a comma. `cupboard run` exchanges
a fresh GitHub OIDC token for narrowly scoped read access and renews it while
its child command runs. It writes each replacement to a temporary netrc
atomically, and selects that file through the child's `NIX_CONFIG`. Nix and
Cupboard's direct HTTP readers reread the netrc for subsequent requests. When
the command exits, the wrapper stops renewal and removes the file. Removing the
file does not revoke issued JWTs; normal token expiry and key retirement still
apply. This lifecycle adds no per-token revocation state.

### Pushing store paths

Current clients select `publication-v1` when the credential response advertises
it, and the legacy protocol otherwise. A client opens the commit WebSocket only
when it has a path to commit, so a push opens none when the server confirms all
of its paths. Every release that advertises `publication-v1` in the credential
response also advertises it in the commit handshake. When the handshake does
not, for example because a proxy removes `x-cupboard-commit-capabilities`, the
client fails each publication on that socket with
`CommitSocketCapabilityMismatchError` and does not switch protocols during the
push.

Credential issuance and `POST /uploads/plan` do not create a named cache.
Planning validates the push ID, reads the authoritative cache lifecycle
generation, and returns advisory `skip`, `commit` or `upload` decisions.
Planning creates no pending uploads, roots or retention decisions, and does not
repair publications or claim reusable blobs. An empty plan still returns the
expected generation and no entries. A requested run root on an empty plan is
neither created nor renewed. Explicit retention-root replacements with no
targets continue through `setRoot`.

A plan request contains at most `uploadPlanMaxPaths` paths, which is 100, and
the tenant object advertises that limit in `x-cupboard-upload-max-paths`. CLIs
up to v0.0.52 send plan pages of 100 paths and cannot send a smaller page after
a refusal, so the limit stays at 100. The tenant object checks each skippable
path's canonical NAR with one R2 head, and a test checks that a full page of
distinct NARs completes within the Free plan's allowance. The tenant object
answers a larger request with `UPLOAD_REQUEST_LIMIT_EXCEEDED`, HTTP 413 and
`data.maxPaths` before it reads any storage. The Worker forwards a plan request
without splitting it.

Each plan includes a SHA-256 operation ID. The canonical UTF-8 JSON array has
these fields, in order: protocol version `cupboard/publication/v1`, tenant,
cache kind, cache name, expected cache generation, push ID, path metadata, and
requested root. Absent values encode as JSON `null`. Path metadata is an array
of store-path hash, store path, NAR hash, NAR size, sorted deduplicated
references, deriver and content address. When the path has build inputs, the
array ends with the sorted deduplicated build inputs and their version. A path
without build inputs therefore keeps the operation ID that it had before clients
could send them. A requested root is an array of root name, retention kind and
duration in seconds, with `null` for a non-duration policy. Omitted retention
becomes `inherit`. Paging, advisory availability, resolved policy defaults and
compressed blob declarations do not affect identity.

Clients stage NARs at `staging-v2/<tenant>/<pushId>/<operationId>.nar.zst`.
Temporary R2 credentials permit this push's new prefix and its legacy prefix,
which unchanged attestation operations still use. Credentials remain write-only,
last at most six hours, and cannot outlast the access token or the 24-hour push
lease.

A client can also accept `confirm-present-v1` on the credential request. When
the server echoes it beside `publication-v1`, the client can confirm planned
`skip` decisions through `POST /uploads/confirm-present` instead of committing
them. A request has the plan's cache generation and 1 to 200 paths. Each path
has its store-path hash, its store path and the client's NAR hash. The
store-path hash must match the store path, and no hash may appear twice in one
request. It needs `upload:commit` and `upload:negotiate`, as publication does.
It can also include a run root, which needs `root:attach`. The server limits a
request to what six subrequests for each path and three for the request allow
out of the whole invocation: 149 paths on the Free plan and 200 on the Paid
plan. It advertises the limit in `x-cupboard-upload-max-paths`. Calls that a
cold start makes before the confirmation reduce only the number of repairs
described below. Before its critical section, the server reads the tenant
status, usage row and cache generation from D1 in one query, and refuses a
tenant without a usage row as a commit does. It then checks that each path with
a row is servable. That check can repair a path's narinfo object, which can take
up to eight more subrequests. The server sets aside two subrequests for the
maintenance reconcile and repairs only as many paths as the rest allow in that
worst case. It answers `missing` for the others. Inside the section, one SQLite
transaction checks that each row still has the version that the servability
check found, extends the path's grace and attaches the path to the run root.
When the `blob-demote` scan finds a NAR missing, the tenant object deletes the
narinfo objects that refer to it and leaves their rows unchanged. The tenant
object therefore records in memory each such deletion of a path that a
confirmation is checking, and the transaction answers `missing` for that path.
The server answers `confirmed` for a path served with the client's NAR hash,
`diverged` with the cache's NAR hash for a path served with another one, and
`missing` for every other path. The cache keeps its version of a diverged path.

Confirmation creates no publication operation or pending upload. A replay
re-evaluates the paths. Its retention changes can only move grace deadlines and
run-root expiries later, so it is safe to repeat. A replay can also repair a
stale narinfo object, which rewrites the object in R2 and queues a purge of its
cached public responses. Without a repair, applying the same confirmation again
changes nothing while the cache's state is unchanged and the replay's deadlines
fall in the same clock hours. Without narinfo repairs, a confirmation makes at
most three D1 calls, and only one when none of its paths has a narinfo row. Each
repair adds up to five D1 calls. The confirmation's maintenance mode is
`when-changed`, so the server reconciles maintenance eligibility only after a
confirmation that wrote rows or failed. That reconcile makes one more D1 call,
or two when it fails. Grace deadlines and the expiry of a run root with a TTL
are rounded up to whole hours. A repeat that needs no repair writes no rows and
makes no reconcile call when its time plus the grace period falls in the same
clock hour as for the earlier confirmation, and its time plus the run root's TTL
does too.

The CLI accepts `confirm-present-v1` and confirms its planned `skip` decisions
before it commits them. It sends at most two pages at a time, starts with the
Free plan's limit and then follows the limit that the server advertises. It
applies its divergence rules to a `diverged` answer as it does to a commit's
answer.

`POST /uploads/dependency-status` reports the state of up to 1,024 store-path
hashes in the cache, in request order. It needs `upload:negotiate`, as
publication does. A path is `in-flight` when the cache has a `pending` or
`committing` upload of the path, with or without a narinfo row: a commit marks
its upload `committing` before it reserves the row. Otherwise a path is `absent`
when the cache has no narinfo row for it, `present` when it has a committed row
without recorded build inputs, and `recorded` with `buildInputsVersion` when the
committed row has build inputs. A cache that was never created or has been
removed has no rows, so every path is `absent`, as other reads answer for such a
cache.

The request declares its `sources`: up to 16 caches and reuse views of the
tenant, in order, from which the run may copy. The CLI declares the run's
reference source and its read caches. Declaring a reuse view declares every live
cache that it includes. A declared private view counts only when the token has
`view:content-read` for it, because the client reads the path through the view.
For an absent path, the answer can include a `source`, one of the declared
caches. The source is live, it is not the destination, it has a committed row
for the path, and `ReuseAuthority` permits the token to reuse from it. When
several declared caches qualify, the source is the first of them in the declared
order, and a declared view supplies its caches in identity order. No other cache
is ever a source, so an open pull request's cache supplies a path only to a run
that declares it. A private cache is never a source for a public destination. A
destination that was never created or has been removed has the access that a
write would create it with: the default cache's access for a named cache, and
public when the tenant has no default cache. The procedure builds the authority
from the tenant object's own cache identities, reuse views and view members, as
negotiation does.

When the rows of the qualifying caches describe different versions of the path,
the path has no source. Two rows describe the same version when they have the
same store path, NAR hash, NAR size, references, deriver and content address.
`semanticVersionCount` defines that comparison once, for reads through a reuse
view and for this procedure, so the caches of a declared view can prevent a copy
from the reference source when their copies disagree with it, as a read through
the view refuses the path. The source is a hint. The procedure reads only
tenant-object SQLite: it does not check the committed edges in D1 or the NAR
objects in R2, as a read through a view does. A copy is a reference publication,
and its commit checks reuse again against D1.

For each absent path, the procedure probes each declared cache through
`narinfo_store_path_hash_cache_idx`, and reads the path's rows once for each
declared view through an index that starts with the hash. The rows of a path
grow with the number of caches that contain it, not with the number of caches
that a view includes. Each read also selects the size of each row, and the
procedure counts each row against the candidate budget of a metadata lookup as
SQLite reads it. One budget of 8 MiB covers the whole request. At the first row
over the budget, the procedure stops reading and refuses the request with
HTTP 413. It reads no rows of a view that cannot supply the destination: a view
that the token may not read, or a private view for a public destination. With a
`source`, the answer includes `via`, the declared cache or view that includes
it, so that the client reads the path through that declared source. A request
without `sources` receives `DEPENDENCY_SOURCES_REQUIRED` and HTTP 400, with a
message that says to update the CLI or the workflow pin. A request with more
than 1,024 hashes receives `UPLOAD_REQUEST_LIMIT_EXCEEDED`, HTTP 413 and
`data.maxPaths` before the object reads any narinfo or cache rows. A request
with more than 16 sources receives `BAD_REQUEST` and HTTP 400. The Worker lists
`dependency-sources-v1` in the `x-cupboard-read-capabilities` header of a
cache's narinfo, `nix-cache-info` and read probes, including a refusal for a
private cache. Earlier servers reject `sources`, so a client sends the field
only to a server that lists the capability.

`cupboard plan dependencies` is the client of these procedures. The flake
publish workflow writes the dependency graph of a cohort's targets to a
versioned document: each output after its build inputs, as a `target`, a
`dependency`, or a path that the cohort publishes itself (`published`). Every
build input must be a node of the graph. The command never copies a published
path. The publication records build inputs only when it creates the row, so the
command records a published path that the cache already has like any other path.
With `--github-oidc`, the command exchanges one token with the push operations
on the destination, `root:attach` for the run root, and read access to the
private reference source and read caches. Without it, the command uses the
cached owner session from `cupboard login` for every request, so neither of its
exchanges narrows the token. With its token the command asks for the status of
every path. It first reads the destination's `nix-cache-info` without
credentials, and refuses any status other than 200, 401 and 404, which come from
the cache read. When the response lists `dependency-sources-v1`, each request
declares the reference source and the read caches that are caches or reuse views
of the tenant, in that order, at most 16 of them, and leaves out the
destination. Against a server that does not list the capability, the command
sends requests without `sources`, and after the first answer it warns that the
server may choose as a source any cache of the tenant that the token may reuse
NARs from. An intermediary, such as a sign-in page, can answer the probe without
the header. When a request without `sources` is refused with
`DEPENDENCY_SOURCES_REQUIRED`, the command asks again with them and declares
them from then on. In both cases the command counts the absent paths of the
graph that have no source, including paths whose sources disagree. Paths that
the run publishes itself do not count. When the count is not zero, the command
warns, and its summary reports it as `absentWithoutSource`. The cache cannot
serve those paths, so it cannot serve the build-time closure of the targets that
need them. A plain 404 means that the server has no `dependency-status`, and the
command reports `unsupported` without writing anything, so the workflow falls
back to probing and republishing. Otherwise the command copies each absent path
that has a `source`, by reference: through the declared source in the answer's
`via`, which is the cache itself or the declared view that includes it. The
command compares the cache or view of each configured source with `via`, so a
reuse view URL with a percent-encoded name also matches. It reads the reference
source with its credential and a read cache with the run's read session. Without
`via`, as earlier servers answer, it reads from the configured source for that
cache, from the cache itself when it is public, and otherwise through the
reference source, which is the view that grants the access. It asks each source
cache for its access at most once. A source whose access probe or metadata
lookup fails is treated as unavailable: the command warns and leaves the
source's paths uncopied, so the paths above them are blocked. A copy that the
commit refuses leaves the path uncopied: the push reports the failed path by its
basename, the command removes it from the copied paths and warns, and it
continues. It also warns about a path that it does not copy because no source
returns its narinfo. A copy sends the build inputs of every copied path, so a
new row can list an input that the command later blocks.

With `--record-build-inputs`, the command records build inputs on present and
copied paths in graph order, including paths recorded at another build-inputs
version. With `--github-oidc` it first exchanges a second token for
`build-inputs:record` alone. Its record requests never include a path above one
that is in flight or uncopied. A refused exchange records nothing. A record that
fails after some pages leaves the earlier pages recorded, because each page is
committed when it lands, and the later paths unrecorded. In both cases the
command still succeeds. Finally it walks the graph from the targets down. A path
that the cache has, but that neither a target root nor the recorded build inputs
of a kept path keep, is attached to the run root. A status shows recorded build
inputs only at the document's version. At any other version, only a `recorded`
or `unchanged` record result confirms them. The command attaches a path by
publishing it by reference with the destination as source, which negotiates it
as present and attaches it through `confirm-present`, so nothing is uploaded.

The walk counts an attached row, a listed row, and a row whose record result
confirmed its build inputs, as keeping those inputs, but nothing protects those
rows while the pass runs. A collection can delete one, and a push or a clear can
leave it without build inputs. After each attach, and after a walk that relied
on a record result of this pass, the command therefore reads the statuses of
those rows again. It treats a path that it could not attach as absent and walks
again. A row keeps its record confirmation while it is recorded at the
document's version. A row at a higher version keeps it only while it shows the
version that the first status read showed, because a newer client that created
the row again may have listed other inputs. The command attaches whatever the
new walk adds, and repeats until a walk after a recheck adds nothing. A pass
whose walk relies only on statuses at the document's version reads no status
again. The copy pushes the copied paths with the run root, so the walk counts
them as attached and never attaches them again. A path that the command cannot
attach, because the destination does not return its narinfo, the lookup fails,
or the push cannot confirm it, is reported as `unattached` with a warning, and
the summary reports the number of attach rounds.

The dependency status reports a path as `in-flight` while an upload of it is
pending, even when a committed row already exists. The pass never attaches such
a path, and it blocks the paths above it. If the pending upload is abandoned,
the row is kept only by whatever kept it before the pass.

A client can also accept `build-inputs-v1` on the credential request. When the
server echoes it, the client can send `buildInputs` and `buildInputsVersion` in
the metadata of each path, in any of the push protocols. Older servers reject
metadata with fields that they do not know, so a client sends the fields only
after the echo. The server writes `build_inputs_json` and `build_inputs_version`
only when it creates the path's narinfo row. That includes a row that replaces a
row whose NAR is missing. A commit or a verification pass that finds a row of
the same narinfo version keeps the row's build inputs. The publication that
created a row therefore decides its build inputs. A path without build inputs
gets a row with both columns NULL.

Build inputs can make the metadata of one path about 1.5 MB. A client that sends
build inputs must accept `build-inputs-v1` in `x-cupboard-accept-capabilities`
on every negotiation, preview and plan request, and the Worker and the tenant
object decide by that header how to treat the request. They refuse a request
that contains build inputs without the header with
`BUILD_INPUTS_CAPABILITY_REQUIRED` and HTTP 400. Requests without it are
otherwise handled as they were before build inputs existed, because CLIs up to
v0.0.35 send a whole closure in one request: no new body limit, paging by count
only, and the same advertised maximum.

For a request that accepts `build-inputs-v1`, the body can have at most
`uploadRequestMaxBodyBytes` (8 MiB), and a larger one is answered with
`UPLOAD_REQUEST_TOO_LARGE`, HTTP 413 and `data.maxBytes`: by the Worker for
negotiation and preview, and by the tenant object for planning. Other plan
requests keep the earlier limit of about 16 MB. The Worker reads such a body
itself, not a copy, up to the limit, joins its chunks into one buffer, and pages
it by the size of its path metadata as well as by count, at most 2 MiB a page.
When the pages need more sends than the subrequests allow, the refusal reports
the paths of the leading pages that fit. The Worker advertises at most as many
paths in `x-cupboard-upload-max-paths` as fit in the limit at 4 KiB a path,
2,047. While the Worker decodes and validates the body, the body, its text, the
parsed JSON and the validated request exist together, each about as large as the
body, so one request at the limit needs roughly 32 MiB. Once it has the pages,
the Worker keeps only the pages and the fields that each page repeats. Six pages
can be in flight, each taking about twice its size as JSON text and as an
encoded body, so up to about 24 MiB. For an unpaged request, the negotiation
hints use the validated request, so the Worker does not copy or parse the body
again. The limit assumes that few such requests run at once in one isolate,
which has 128 MB; nothing enforces that, so several concurrent requests at the
limit can exhaust it. The Worker does not page planning requests or
`publish-batch` messages. A client that sends build inputs must therefore page
negotiation, preview and planning requests by bytes as well as by count, keeping
each plan request within 8 MiB, and keep each `publish-batch` message within its
4 MiB limit.

`cupboard push` and `cupboard build-push` send build inputs when
`--build-inputs-file` gives them a document of them, which
`@cupboard/protocol/publish-plan` versions like the roots document. The push
then accepts `build-inputs-v1` on the credential request. Only after a
successful credential response echoes it does the push add each listed path's
build inputs to the path's metadata. Each negotiation or plan call decides once
whether it sends build inputs, and then accepts the capability on every page of
that call. Preview never sends build inputs, so it never accepts the capability.
The push splits each negotiation or plan request that accepts the capability so
that its JSON body stays within `uploadRequestMaxBodyBytes`, and pages each part
by count. Negotiation pages follow the maximum that negotiation responses
advertise, capped at `buildInputsUploadMaxPaths`. Plan pages start at
`uploadPlanMaxPaths`, the protocol's limit for a plan request, and follow the
maximum that plan responses advertise. The commit socket already ends a
`publish-batch` message before it would exceed 4 MiB.

The document accepts a list of any length, so one path with more build inputs
than a row can store does not make the whole file invalid. A path with more than
8,192 build inputs, more than `buildInputsMaxJsonBytes` of them, or references
and build inputs that together exceed `pathEdgesMaxJsonBytes` is published
without build inputs, with a warning, and the other paths of its request keep
theirs. The backfill client reports such a path as `limit-exceeded` without
sending it. Without the echo, the push sends no build inputs and accepts the
capability only on the credential request, so its upload requests are those of a
push without build inputs.

The paced WebSocket accepts `publish-batch` with complete metadata and expected
generation. Clients commit every selected path that confirmation has not
retained, including `missing` paths. They commit every `skip` decision when the
server does not echo `confirm-present-v1` or answers `NOT_FOUND`. When a
confirmation request fails for another reason, the client logs a warning and
commits every planned skip of that negotiation group, including skips on pages
that the server had already confirmed. The uploads in the same group go ahead.
The server derives staging keys and rechecks availability and reuse authority. A
`publication-accepted` frame follows durable SQLite admission. `upload-required`
asks the client to send bytes and resubmit the same operation. Admission keeps
the row of a committed path that cannot be served, for example because its NAR
is gone, and asks for bytes. An upload of the same NAR restores the canonical
NAR, and the committed row is served again. An upload of another NAR replaces
the row in the gate that records the upload's charge. A charge that fails, is
over quota or misses the recovery deadline leaves the row unchanged. A charge
can also reach D1 without the replacement, after a reset or after the wait for
it timed out. Garbage collection then deletes the edge of the upload's
generation once that charge can no longer reach D1, 10 minutes after its
deadline. The deadline is the recovery deadline, or one hour after the
replacement is planned for an upload without one. A reference-only publication
fails if bytes are required and it has no NAR source. Batches contain one to 100
entries and encoded messages are limited to 4 MiB.

First admission creates or adopts the expected cache generation and captures
retention. A deletion between planning and admission is a removal after the push
started, so admission refuses the entry with the `cache-removed` verdict or
`generation-conflict`, as the section on cache removal describes. The durable
`publication_operation` record and pending-work ownership are written in one
SQLite transaction. Cache registration, D1 references and R2 writes retain their
existing recoverable transitions. Replays do not create another pending upload,
change a supplied compressed declaration or extend the original grace decision.
Every first accepted operation captures a grace decision, including an operation
that confirms an already-served path. That confirmation can therefore extend the
path's retention to the confirmation time plus grace, rounded up to a whole
hour; legacy skips leave its deadline unchanged. Completed operations retain
their resulting path identity after pending cleanup.

A commit can find its path already committed by another upload, or lose the
reservation to another upload of the same path. Outside the critical section, it
then checks that the cache serves the other upload's generation, and applies its
own grace decision to that generation. The grace write compares only the row's
generation and NAR hash, and demotion deletes the narinfo object without
changing the row. The commit therefore also watches the path with the in-memory
demotion record that `POST /uploads/confirm-present` uses. When demotion deletes
the path's narinfo object during the check, a commit that found the path
committed goes on with its own bytes and defers to verification, which restores
the NAR. A commit that lost the reservation leaves its upload for verification.
Neither reports the path as `already-present`.

Verification of an upload that lost the reservation follows the same rule. While
the winning upload has no committed reference, the verified upload stays
pending, and a later pass tries it again without decoding the NAR again. The
wait before that pass is a quarter of the time since the upload was created,
between 10 seconds and 10 minutes, so an upload whose winner stays uncommitted
checks less often the longer it waits. The winner can still fail verification,
which releases the row, and the waiting upload then reserves the row and is
stored. Once the cache serves the winner, the pass applies the upload's grace
and root decisions to the winner's generation and clears the upload. A session
that accepted `conceded-verdict` receives a `verdict` frame with the status
`already-present` and the winner's NAR hash, and the client applies the
divergence rules to that hash. An earlier client fails the whole session on a
frame that it cannot parse, so any other session receives `absent`. An upload
whose bytes fail verification receives `absent` when it has lost the
reservation.

A reuse commit can fail to materialise after another commit of the same
reservation was charged, for example when deletion has removed the tenant's
ownership record for the NAR. The commit then applies its grace and root
decisions to the charged generation and reports the path as `already-present`,
but only when the cache serves that generation. The charge read in D1 cannot
show that the NAR has gone, so the commit checks availability and watches the
path for demotion until its gate decides. When the check fails, the commit
fails, the charged row stays, and the client negotiates the path again.

A verification pass can find an upload's generation already charged, for example
when an earlier pass charged it and stopped before it cleared the upload's row.
The pass makes the same availability check and watches the path for demotion
until its gate decides. When the cache serves the generation, the pass applies
the upload's grace and root decisions to it, queues attestation inheritance for
it, and the upload that made the charge receives `servable`. When the check
fails or demotion removes the path, the pass applies no grace, attaches no root
target, queues no inheritance and, for an exhausted upload, queues no reconcile
of the path. The upload receives `absent`. That answer keeps a publication
operation accepted and makes the client negotiate the path again.

A pass that finds an upload's generation committed, with its narinfo object and
NAR present, finishes the upload without decoding its bytes. It watches the path
for demotion from that check until its gate. When demotion removes the path, the
pass treats the generation as not committed. An upload that still has its staged
bytes is then verified, and promotion restores the NAR. A reuse upload, or one
whose staged bytes are gone, receives `absent`.

Unfinished recovery stops 24 hours after first acceptance. Push expiry does not
cancel accepted work, but prevents new operations and new transfers. Claims,
verification requests and the D1 publication fence enforce the recovery
deadline, so a worker cannot charge a commit after it. Expiry first checks
durable completion. When the path's current generation with the operation's NAR
was charged before the deadline, by this upload or another one, expiry publishes
the narinfo object if it is missing and then completes the operation with its
grace and run root, whether or not another started commit shares the
reservation. A failed publish leaves the operation accepted for the next expiry
run. An operation whose charged path cannot be served, for example because its
NAR is gone, expires with the verdict `absent`, and the path keeps its row for a
later upload to restore or replace. Expiry checks servability before its gate
and watches the path with the in-memory demotion record until the gate decides.
An operation also expires as `absent` when demotion deletes its narinfo object
in between. Expiry releases the reservation of an unfinished operation through
recoverable cleanup, unless another started commit shares it. Successful
publications use ordinary canonical-object retention. Terminal operation records
are pruned after the later of push expiry and recovery expiry, plus 15 minutes.
The alarm wakes for them at the next multiple of five minutes, so the records
that become prunable in one five-minute window share one wake. A run prunes at
most 1,000 records; when more are due, the next run starts at once. The alarm
wakes at recovery deadlines exactly. A completed replay in `publish-batch`
rechecks availability; repair requires the original lease and recovery window.
Otherwise the client must start a fresh push. The replay watches the path with
the in-memory demotion record from its first availability check until admission
decides whether it needs bytes. When demotion deletes the path's narinfo object
in that time, the replay treats the path as not served and asks for its bytes
again.

Reconnects resend complete unacknowledged entries and use
`subscribe-publication` for acknowledged operations. Capability loss after an
ambiguous acceptance fails explicitly. Compatibility fallback occurs before
new-protocol uploads or commits. Confirming existing availability does not count
as uploading or building a path, and existing divergence and provenance rules
still apply.

Commit credit paces admission and commits, and the client sends
`subscribe-publication` without spending credit. The server therefore does not
admit an operation or start a commit for a subscription from a client that
accepts `publication-refusal-reasons`. The server does run the expiry pass for
an accepted operation past its recovery deadline before it answers. An operation
that needs work, because its commit has not started or its completed path is no
longer served, is refused with the reason `resend`. The client then sends the
entry again in a `publish-batch` message, which admission handles like any other
replay. A resend does not use one of the entry's error retries, and the client
accepts one `resend` for each subscription.

The releases v0.0.47 to v0.0.49 accept `publication-v1` but not
`publication-refusal-reasons`. They know only six refusal reasons and fail the
whole session on any other reason, so the server does not send them `resend`,
`declaration-changed` or `parameters-changed`. A client that accepts
`publication-refusal-reasons` fails only the refused entry when it does not know
a reason, so a later reason needs no new capability. When a client without the
capability subscribes to an operation that needs work, the server admits the
entry as it admits a `publish-batch` entry. The client does not count a
subscription against its grant, so the entry counts as one in-flight entry of
the tenant's commit credit while it runs, even when the tenant has no
unallocated credit. Every subscribed entry runs under the tenant's commit entry
semaphore, so these entries exceed the tenant's credit budget by at most the
semaphore's size. A changed declaration and changed parameters are refused with
`invalid-publication` and status 409.

An `error` frame, and a `publication-refused` frame with the reason
`temporary-failure`, include `retryAfterSeconds` when the refusal has a retry
delay and the client accepts `refusal-retry-after`. The client waits for that
delay, up to 60 seconds, before it sends the entry again. Without the field, it
uses its own backoff. An earlier client fails the whole session on a frame with
a field that it does not know, so the server sends it the frame without the
field.

The server answers every subscription, and a `publish-batch` entry for a
concluded operation, as follows. A `publish-batch` entry whose operation needs
work goes through admission and never receives `resend`.

- Pruning removes an operation record only after its push expires, so an
  operation without a record and with an unexpired push was never accepted. An
  entry with no operation record is refused with `invalid-publication` 404,
  unless its push ID is authentic and has expired. For an entry with an expired
  authentic push ID, the server refuses with `generation-conflict` if the cache
  was deleted or recreated. Otherwise the entry receives the `settled` frame for
  the path if the path is served with its NAR and, for an entry with a run root,
  the root includes the path. It receives `push-expired` in every other case.
- A failed operation receives the verdict frame that a live session received. It
  keeps that verdict, including `absent`, when another operation later publishes
  its path and NAR, until its record is pruned.
- An expired operation is refused with `recovery-expired`.
- A completed operation whose cache was deleted or recreated is refused with
  `generation-conflict`. Cache deletion fails an accepted operation, which then
  receives the `absent` verdict.
- A completed operation whose path is served with its NAR receives the `settled`
  frame for the path. One whose path is served or committed with another NAR
  receives the `absent` verdict. A completed operation whose path is not served
  and has no committed replacement needs work.
- For an accepted operation past its recovery deadline, the server first runs
  the expiry pass for that operation, even while the tenant's expiry pass waits
  for its retry time. When verification has already committed the generation,
  the entry then receives the `settled` frame for the path. When the expiry pass
  fails, the entry is refused with `temporary-failure`.
- An accepted operation whose commit has started receives `deferred`, or the
  verdict that verification recorded. One whose commit has not started needs
  work. A `deferred` answer also requests verification, so an operation whose
  commit stopped before it requested verification still receives its verdict.

A replay reads the operation record, the pending row, the cache and the path's
local narinfo row after the D1 and R2 reads that its answer needs. If any of
them has changed, or the path was recommitted between the replay's reads, it
tries again, and after three attempts it refuses the entry with
`temporary-failure`.

Each message on the commit socket runs in its own invocation of the tenant
object, with its own [subrequest allowance](#the-subrequest-allowance). A
message of up to 100 entries can need more calls than the Free plan's allowance.
When the allowance refuses a call or a budget check of an entry, the object
answers that entry with status 429. It also answers every entry of the message
that has not started with status 429, without running it. Entries that are
already running either finish or receive the same answer. A `publish-batch` or
`subscribe-publication` entry is refused with `temporary-failure`, also when the
refusal comes during its commit, and a `commit`, `commit-batch` or
`subscribe-identity` entry receives an `error` frame.

The CLI sends such an entry again at once, ahead of every queued entry, so it
runs first in a later message with a fresh allowance. This answer does not count
against the entry's three retries. The tenant object starts a message's entries
in order and runs at most six at once, so the first entry of a message shares
the allowance with at most five other entries. When an entry that was first in
its message receives the answer, the CLI retries it like any other 429, with
back-off and at most three times, and then fails it. CLIs up to v0.0.52 treat
every such answer like any other 429: they send the entry again after a back-off
of half a second, then one and two seconds, behind the entries that they have
queued meanwhile, and fail the entry after its third retry. A full message of
fresh publications on the Free plan refuses its last entries, so on those
releases a large push can fail when one entry lands among the refused entries
four times in a row. Each step of a commit or a publication can run again after
an interruption, so an entry that stopped partway completes when the client
sends it again.

For both protocols, the client opens its publication session on the first commit
or upload renewal.

The following walkthrough describes the compatibility protocol. Compression,
verification and canonical promotion use the same machinery for both protocols.
The requests are under the tenant URL.

1. The CLI asks for an upload credential with `POST /uploads/credential`. The
   tenant's object returns two things:
   - a push ID, signed with HMAC using `PUSH_ID_SIGNING_KEY`, which is valid for
     24 hours;
   - a temporary R2 credential. The object creates this itself from the R2 API
     token, without calling Cloudflare.

   The credential only allows `PutObject` and the multipart-upload actions, and
   only under `staging/<pushId>/`. It can't read or list objects. It lasts at
   most six hours, and never longer than the CLI's access token.

2. The CLI connects its commit session with `GET /commit` when the session first
   needs it. This is a hibernatable socket on the tenant's object. The server
   sends credit frames to control how fast the CLI can send commits.

3. The CLI asks what to upload by calling `POST /uploads` with the store path,
   NAR hash, NAR size and references of each path. The control Worker first
   reads shared facts from D1, as hints. The tenant's object then decides what
   happens to each path:
   - `skip`: the path is already committed in this cache.
   - `commit`: this tenant already refers to a verified NAR with that hash, so
     no bytes need uploading.
   - `upload`: the CLI must upload the NAR, and the response gives it a staging
     key.

   A pending upload expires 15 minutes after negotiation unless a commit or a
   renewal extends it. The CLI therefore negotiates a small group of paths only
   when an upload worker is free, with one negotiate request in flight at a
   time. The first group has as many paths as there are upload workers. Later
   groups grow when most decisions are `skip`.

4. Each upload worker compresses one NAR with zstd and uploads it straight to
   R2, using an S3 client. NAR bytes never pass through a Worker.

   Local NAR export preserves raw filename and symlink-target bytes, including
   non-UTF-8 sequences. It follows Nix's `use-case-hack` setting, which defaults
   to enabled on macOS. It removes Nix's case-collision suffixes from archive
   filenames before sorting entries, but uses the physical filenames to read the
   tree. Symlink targets remain unchanged. Entries that restore to the same
   filename are rejected.

   The compressed NAR has an independent zstd frame for every 16 MiB of NAR,
   with the frame's content size in its header. Every frame starts at a fixed
   position in the NAR and can be decoded on its own. A part of the upload can
   therefore be recompressed from the store by compressing only the frames that
   it overlaps. Nix 2.35 [writes the same layout][nix-zstd-frames]. The CLI
   compresses at zstd's default level and also adds a content checksum to each
   frame, which Nix does not. Decoders that follow RFC 8878, including Nix's
   decoder and the server's verifier, read the concatenated frames as one
   stream. Node's zstd decompressor stops after the first frame.

   Each upload worker compresses its NAR's frames one after another, each with
   its own zstd stream, and writes the NAR's bytes into the current frame's
   stream as it reads them. The frame lengths follow from the NAR size that the
   CLI negotiated, and a NAR with more or fewer bytes fails its upload.

   [nix-zstd-frames]: https://github.com/NixOS/nix/pull/15550

   R2 allows at most 10,000 parts in a multipart upload. It requires every part
   except the last to have the same length, and a part's length is fixed when
   its request starts. The uploader sends the compressed NAR in parts of S = 8
   MiB. A NAR whose compressed size could need more than 9,999 parts gets larger
   parts, rounded up to whole MiB, which keeps one part in reserve for padding.
   - The first part is compressed into memory. A NAR that ends inside it is sent
     with one `PutObject` of its exact length.
   - Otherwise the uploader starts a multipart upload and sends the first part.
     It then releases the first part's memory.
   - Before each later part, it estimates the compressed bytes that remain from
     the NAR's compression ratio so far. While the estimate is at least 2S, the
     part is streamed: its request starts with a length of S, and its body sends
     the compressed bytes as they are produced. When the estimate is below 2S,
     the part is compressed into memory before it is sent, so the last part has
     its exact length. The estimate is checked again before every part, so a
     part can be streamed after a buffered part when the ratio rises.
   - If a streamed part's compressed bytes end before S, because the estimate
     was too high, a zstd skippable frame fills the rest of the part. A
     skippable frame has at least 8 bytes, so when fewer than 8 bytes are left,
     the frame continues into one more part of 1 to 7 bytes. Decoders skip the
     frame. The narinfo's FileSize and FileHash describe the stored object,
     padding included.

   R2 resets a request whose body sends nothing for about 15 seconds, so nothing
   else may delay the body. Once a part's request has started, its body waits
   only for the compressor and the NAR source.

   The S3 client never retries a request itself, because a streamed body cannot
   be sent twice. The uploader sends a request again, up to five attempts in
   all, when the connection failed or R2 returned a server error, timed out or
   asked the client to slow down. Before each new attempt it waits about 0.5 s,
   1 s, 2 s and then 4 s, each shortened by a random amount of up to half so
   that uploads that failed together are unlikely to retry together. Each
   request also fails when its connection sends and receives nothing for five
   minutes, so a connection that a NAT or proxy dropped fails and is retried.
   Five minutes is far longer than R2's reset of a stalled body, and leaves R2
   time to complete a large multipart upload.

   A buffered part is sent again from memory. A streamed part is recompressed
   from the store:
   - As the compressor produces each frame, it records the frame's compressed
     offset and the SHA-256 digest of its compressed bytes. At the start of each
     streamed part, it also records the digest of the frame's bytes before the
     part.
   - To send the part again, the uploader closes the NAR source and reopens it
     at the start of the frame that contains the part's first byte. The NAR is
     never open twice at once, so recompressing needs no second connection to an
     ssh-ng store. The uploader compresses the NAR from there and discards the
     bytes before the part once their digest matches. When a recompressed frame
     ends, it is checked against the digest that the first read recorded. The
     bytes up to the first read's position are also checked before the last of
     them is sent. The part then continues with bytes that the first read has
     not reached, and the compressor continues from there for the remaining
     parts.
   - The compressor keeps the state of the NAR hash at the start of each frame.
     A rewind returns the hash to its state at the start of the reopened frame
     and hashes the bytes that are read again. The first read hashes NAR bytes
     ahead of the compressed bytes that it returns, so some of the bytes read
     again were hashed but not sent. Hashing them again makes the NAR hash
     describe the NAR that the stored object decodes to, even when those bytes
     changed between the two reads.
   - A mismatch means that the store path changed. The uploader aborts the
     multipart upload, so R2 keeps no object.

   Every other failure also aborts the multipart upload. Before another attempt
   at a part, the uploader waits for any chunk that the failed attempt was still
   reading, so the next attempt starts where the first read stopped. When no
   attempt follows, or the upload is cancelled, it aborts without waiting, and
   the NAR source closes once its read returns.

   A completion request that fails with a retryable error may still have
   completed the upload, and the next attempt then fails with `NoSuchUpload`.
   The uploader then reads the object's size and ETag with `HeadObject`. The
   upload counts as complete only if the size equals the bytes sent and the ETag
   equals the multipart ETag of the parts: the MD5 of the parts' binary MD5s, a
   hyphen and the number of parts. Otherwise it fails with
   `UnverifiedMultipartUploadError`.

   A local store path is reopened at a NAR offset by walking the tree's
   metadata. The contents of the files before the offset are not read. An ssh-ng
   store can only stream a NAR from its start, so recompressing a late part of
   an ssh-ng NAR streams every byte before it again.

   For each upload worker, the uploader keeps about B + C + 2P + 3O in memory:
   - B, one part compressed into memory: up to S = 8 MiB;
   - C, the zstd stream: about 4 MiB at the default level, including its 1 MiB
     output buffer;
   - P, a 1 MiB piece of NAR (two at a time);
   - O, a 1 MiB chunk of compressed output (up to three).

   This is about 17 MiB of buffers.

   While the bytes are being sent, the CLI sends a `renew-uploads` message over
   the commit WebSocket every five minutes, if the server advertises that
   capability. For an upload of the same push that has no verdict and has not
   expired, the server sets the expiry to 15 minutes after the renewal, but
   never later than six hours after negotiation.

   The uploader also hashes and measures the final compressed object, including
   any skippable padding. Buffered retries reuse the hashed bytes; streamed
   retries check recompressed bytes against the first read and hash only new
   bytes. The CLI includes this file hash and size in a `commit-batch` entry
   only when the current connection advertises `blob=1`. It repeats the
   declaration on an unacknowledged commit after reconnecting, and on a
   `subscribe-identity` entry when that operation advertises `blob=1`. An older
   server receives the existing entry without the declaration. A replacement
   upload after expiry declares the hash and size of its newly uploaded bytes.

   When the upload finishes, the upload worker commits it and waits for the
   server's acknowledgement before it takes another path. The CLI sends commits
   one at a time or in batches of up to 100. It waits for verdicts after every
   path has been acknowledged. If a declared NAR size is over 4 GiB, the server
   refuses the commit with 413.

   When the server advertises the `blob` attribute on the `commit-batch` and
   `subscribe-identity` capabilities, a batch entry can also declare the SHA-256
   and size of the compressed object that the CLI uploaded. The server keeps the
   first declaration for each upload and refuses a commit that declares
   different values with 409.

5. The object records the upload as pending, and adds a `tenant-verify` job to
   the queue. A committed upload whose verdict is still `committing` or
   `pending` remains after its expiry, and a resent commit for it waits for the
   same verification. The queue consumer verifies the bytes. It claims a batch
   of up to 32 uploads, totalling at most 4 GiB of declared NAR size, and
   verifies two uploads at a time. It passes each staged object, in order and in
   chunks of up to 1 MiB, through native zstd decompression and SHA-256. It
   compares the result with the NAR hash and size that the CLI declared. Unless
   the consumer also writes the canonical object (see below), the same pass
   hashes and measures the compressed bytes, so the stored file hash and file
   size come from the server, not from the client. A frame that needs a decoding
   window larger than 8 MiB counts as undecodable.

   One R2 stream delivers less than the decoder can consume, so the consumer
   also reads ahead with ranged gets. The object is divided into 8 MiB blocks. A
   sequential stream, the head, reads the block that the decoder needs next, 1
   MiB at a time. Before each read, the consumer starts ranged gets for the
   following blocks, each into an 8 MiB buffer, while a buffer is free. One
   verification keeps at most four buffers. When the decoder reaches a
   prefetched block, the consumer cancels the head and passes the block on from
   its buffer. The buffer returns to the pool once the decoder has consumed it.
   When the next block has not been prefetched, the head reads it. If the
   consumer cancelled the head for an earlier prefetched block, it first opens a
   new head at that block. Every get after the first asks for the first get's
   ETag. If the object changed or was deleted in between, or a body ended early,
   the upload is abandoned and a later pass retries it.

   The Worker keeps one pool of four 8 MiB buffers for each isolate, because
   Cloudflare applies the 128 MB memory limit to the isolate and concurrent
   queue invocations can run in the same isolate. A verification takes a buffer
   only when one is free. Otherwise it reads that block from the head, so a
   verification never waits for memory and two verifications cannot wait for
   each other. When verification stops early, each range finishes the read in
   progress before the consumer cancels it, because a read cancelled midway can
   keep its buffer. A stall or the end of the pass cancels reads at once; the
   pool then replaces any buffer that a read kept.

   Each ranged get, and each new head, counts against the invocation's
   subrequest allowance. When a pass claims its uploads, it sets one subrequest
   aside for the first get of each upload. When a verification starts its first
   range after the head, it sets one aside for the new head that may follow.
   Before each ranged get, the consumer checks that the allowance still covers
   the range and, if none is set aside yet, the new head. If it does not, the
   head reads that block too.

   The consumer abandons an upload when 60 seconds pass without any read of the
   staged object completing, whether from the head or from a ranged get, and a
   later pass retries it. There is no limit on the total time for one upload,
   but the whole pass stops when its 14-minute budget ends.

   The consumer sends each verdict to the tenant's object when its verification
   finishes. Verdicts that finish while a call is in progress go in the next
   call. When a call fails, the consumer repeats it with a new stub, because
   Cloudflare documents that many exceptions leave a stub broken. Cloudflare's
   [error-handling guide][do-errors] says that an error marked `retryable` can
   be retried for an idempotent request, and that an error marked `overloaded`
   should not be retried. The guide does not mention the `durableObjectReset`
   mark. The consumer also retries a reset, because its calls are idempotent and
   a reset discards only the object's in-memory state.

   After a retryable fault or a reset, the consumer waits 1, 2, 4, 8 and 15
   seconds between attempts. These waits total 30 seconds, plus the time that
   the attempts take, and cover the restart of a tenant object that the runtime
   has reset. After any other failure, it makes two more attempts, 500
   milliseconds apart. Each of the two schedules counts its own attempts during
   a run of consecutive failures, and a successful call starts a new run. Once a
   schedule is spent, a later failure of that kind gets no retry until a call
   succeeds. The next call includes the verdicts of a failed call. After an
   overload, the consumer sends no further record call in the pass, and the pass
   fails.

   The object stores the verdicts of a call before it applies any, and its
   verdict drain applies stored verdicts from its alarm. A record call that
   reaches its budget while it applies verdicts replies `timed-out` and lists
   the uploads without a stored verdict. When that list is empty, the consumer
   treats the verdicts as recorded and sends them no further call. An object of
   an earlier version does not send the list, so the consumer then retries as
   after any other failure.

   The object can receive a verdict twice when a reply is lost. While the pass
   still owns the claim, the object stores the same verdict again. Once the
   verdict has been applied, the pass no longer owns the claim and the object
   skips the verdict. For a canonical object that the consumer wrote, it gives
   up only a version that is still pending for the same pass, never a live one.

   The consumer renews its claims when the pass starts and then every three
   minutes. A renewal that fails with a retryable fault or a reset is repeated
   with a new stub after the same waits. If the renewal still fails, the pass
   stops. A renewal that is still in progress when the pass finishes is
   abandoned.

   If the pass stops or fails before its budget ends, the consumer releases the
   claims on uploads without a recorded verdict and fails the queue message,
   which the queue delivers again after 60 seconds. The next pass can then claim
   those uploads at once, without waiting for their six-minute claim leases to
   expire.

   [do-errors]:
     https://developers.cloudflare.com/durable-objects/best-practices/error-handling/

   When a commit declared the compressed object's SHA-256 and size, and the NAR
   has no canonical object yet, the consumer promotes the upload in the same
   read. It asks the tenant's object to reserve the next version of the
   canonical object, `nar/<narHash>.<n>.nar.zst`, for its claim. It then sends
   every chunk, from the head or from a prefetched block, both to the decoder
   and to a conditional R2 put of the declared size. A buffer returns to the
   pool only once both the decoder and the put have finished with its chunks. R2
   checks the body against the declared SHA-256 and stores nothing if they
   differ. The consumer keeps back the last chunk until the NAR hash and size
   match. For a NAR that fails verification, the put therefore cannot complete,
   and the consumer aborts it. Both cases record `mismatch`.

   R2 fails a put whose body receives no bytes for about 75 seconds, and keeps
   one open across a 60-second gap. A block that a ranged get read ahead reaches
   the put only once all of it has arrived, so reads can complete while the put
   receives nothing. In this mode the consumer therefore abandons the upload
   after 30 seconds without a completed read, and also after 30 seconds in which
   the put receives no bytes. The second limit also covers the work after the
   last read and R2's answer to the put. When the pass claims a declared upload,
   it also sets one subrequest aside for the canonical put.

   The consumer uses the declaration only together with this write. An upload is
   verified as described above, and the tenant's object copies its staged object
   in step 6, when the commit has no declaration, when the NAR already has a
   canonical object, when the reservation fails, or when an earlier attempt for
   the upload failed. The last case keeps a failure that only the write can hit
   from repeating until the upload is exhausted.

   The consumer has at most six R2 requests waiting for a response at once,
   which is the Workers limit for one invocation. The first gets, ranged gets,
   new heads and puts of every verification in the pass share this limit. A get
   counts until R2 returns the object, and a put waits until R2 has received its
   whole body, so it counts for the whole write. A put's body needs gets that
   can start after the put, so puts never take the last connection. A request
   counts against the invocation's subrequest allowance as soon as the consumer
   makes it, also while it waits for a connection.

6. If the bytes match, the tenant's object promotes them. If the consumer wrote
   the canonical object, the tenant's object reads only that object's metadata
   and copies nothing. Otherwise the tenant's object copies the bytes to
   `nar/<narHash>.<n>.nar.zst`, and asks R2 to check the SHA-256 again and to
   write the object only if the key doesn't already exist. The tenant's object
   then marks a newly reserved incarnation live and writes the `blob_state` row.
   The commit pipeline then runs its charge batch in one D1 batch. The batch
   inserts the `blob_ref_storage` reference, the `publication` row and the
   `tenant_blob` row, charges the tenant's usage, and clears any reaper deadline
   on the `blob_state` row. Finally the object publishes the path: it writes the
   signed narinfo to R2, and sends the result to the CLI over the waiting
   WebSocket.

   A commit and a verification pass publish a narinfo in the same way, and the
   publications of one path run one after another. The R2 put of the narinfo
   runs outside a critical section and has a deadline of 15 seconds, the cap
   that the bounded bindings apply to every other storage call (`perCallCapMs`
   in `do/deadline.ts`). The bucket's puts have no cap of their own, because a
   NAR upload can take minutes. When the put misses its deadline, the
   publication fails with a retryable error and the upload keeps waiting for its
   verdict. A commit answers with a 503 error frame, which the CLI retries, and
   sets the verification backstop, so a retry or a later verification pass
   publishes the path. The next write or delete of the same narinfo object first
   waits for the abandoned native put to finish. When it has not finished within
   15 seconds, that write is refused with a retryable error, so a late put
   cannot land after a newer write or a delete. The tenant object keeps this
   record in memory, so the guarantee applies only while the instance that
   issued the put is alive. After a reset, verification and reconciliation
   repair the object.

   Each write for an entry of the charge batch requires that `blob_state` still
   records the incarnation that the commit pipeline probed, and that the
   `object_incarnation` row, if one exists, records that incarnation as live.
   The batch ends by reading each entry's reference, so a refusal can be told
   apart from an idempotent replay. A refused entry becomes a `deferred` commit.
   For a reuse commit, verification then reports the path `absent` and records
   the NAR as missing, so the next negotiation asks for an upload. For an upload
   that verification is promoting, the object keeps the verdict and applies it
   again from its alarm. A `copy` verdict then uses a live version of the NAR if
   one exists, and otherwise promotes the staged object as a new version. A
   `written` verdict finds its object missing or its incarnation retired, so the
   verdict is discarded and a later pass verifies the staged bytes again.

   When a received verdict reports a write for a claim that the consumer no
   longer owns, the tenant's object marks its version absent only while that
   version is still pending for the same owner. It then queues the object for
   deletion after the late-write horizon. A recorded verdict discarded before
   promotion leaves its reservation on the upload row. The upload row records
   each reserved version until a promotion activates it. When the upload leaves
   verification, the tenant's object gives up a recorded version under the same
   pending-owner condition, also when the consumer stopped during the write
   without reporting a verdict. A newer reservation also queues the older
   version for deletion. A later pass verifies the upload again.

   If the bytes don't match, the object deletes the staged object and records a
   final `mismatch` result. The same happens when R2 refuses the copy because
   the staged object changed after verification read it. If the charge would
   take the tenant over its quota, the result is `over-quota`.

7. The push decides how long the paths are kept. It can specify a retention root
   with `--root`, pin each path with its own `pin:<hash>` root, or publish into
   the cache's grace period with `--no-retain`. Garbage collection deletes
   anything that no root or grace period is keeping.

### Exchanging tokens

cupboard doesn't store passwords. Instead, a client signs in by exchanging an
OIDC ID token from an identity provider for a cupboard access token.

To get a tenant token, a client sends an ID token to `POST /t/<tenant>/token`.
This is an RFC 8693 token exchange. The tenant's object matches the token
against its trust rules, by issuer, audience, subject and claims. If a rule
matches, the object issues an access token: a JWT signed with EdDSA, whose
issuer is `https://<host>/t/<tenant>`. The token contains the rule's grants as
RFC 9396 `authorization_details`.

How long a token lasts depends on the subject token's audience and the requested
grants:

- A sign-in gives a token that lasts 10 minutes, and a refresh token. The
  refresh token's family expires after 30 days.
- An exchange whose verified audience matches the tenant URL after trailing
  slashes are removed gets a 15-minute access token and no refresh token. So
  does an OIDC exchange that requests only content-read grants.

Explicit external exchanges can combine grants from eligible rules, including
separate actions for the same resource. The response grants only the requested
actions and resources. After signing, the server re-evaluates the exact
authority against current policy and its current preferred identity tier. A
replacement matching rule can permit the request; a rule in a less preferred
tier cannot supply authority while a more preferred tier matches. When a single
rule covers the response, `cb_rule` remains an audit claim. Request
authorisation uses the issued grants and does not depend on that audit claim.

Implicit interactive exchanges keep their existing single-rule selection.
Composition creates no refresh session for a CI exchange or a read acquisition.

Every tenant access token also contains, in `cb_identity`, the verified OIDC
identity that it was issued for: the issuer, the subject, the audiences and the
other string claims that trust-rule selection reads. The claim is sealed with
AES-GCM. HKDF derives the key from `PUSH_ID_SIGNING_KEY` with a random salt for
each token and the `info` label `cupboard/access-identity/v1` with the tenant.
The token's subject is the additional authenticated data, so the sealed value
opens only in a token with the same subject. Anyone with the token can't read
the identity. Verification checks only that the claim is present and well
formed. The tenant object opens it when the token creates an access key.

A token issued with a refresh token, or from a refresh family, also contains the
family's id in `cb_session`. Revoking that session with `session:revoke` deletes
the access keys below it. A logout, an expiry and a replayed refresh token end
the family and keep those keys, because a replay also follows a lost refresh
response. Attenuation copies `cb_identity`, `cb_rule` and `cb_session` into the
narrower token without opening the identity. A tenant access token without
`cb_identity` is refused.

A replay deletes the family's members, sets `replayed_at` on the family row and
advances its generation. No refresh token of the family authenticates again, and
a token from the session can no longer create a key below it. A rotation that
read the family before the replay fails its compare-and-set on the generation. A
retry is refused because the family has `replayed_at` set. When a logout, a
refresh after expiry, the member limit or a change of policy ends a family, the
tenant object deletes the family's members and leaves a replayed row in place.
Collection deletes that row once the family has expired and `retained_by_keys`
is clear. The presenter of the replayed token gets the problem
`refresh-token-replayed`.

The replay also sets `retained_by_keys` when access keys remain below the
session. Deleting or collecting the last of them clears it. `session list` shows
an unexpired family and a retained one, with the number of keys below each, and
`session revoke` deletes either. Collection and the maintenance schedule read
families through `refresh_session_family_collectable_idx`, a partial index that
leaves out retained families, so their cost does not grow with the number of
retained sessions. Releases before migration `0090_access_keys` read families
through `refresh_session_family_expires_at_idx`. The index can be dropped once
no supported rollback target predates `0090_access_keys`.

The tenant object verifies an access key on every admin, upload and commit
request, and on every key verification that the control Worker asks of it. The
key's record must exist and must not have expired. The SHA-256 hash of the
presented secret must match the stored hash in a constant-time comparison. An
enabled trust rule must still allow the key's root identity the key's grants, by
the same selection that a refresh uses. A key that fails the rule check keeps
its record and works again if a rule allows it later. Revoking a session or a
key deletes every key below it, so an existing record has no revoked ancestor.

The tenant limit compares `access_key_state.key_count` with the maximum.
Triggers on `access_key` increment it on every insert and decrement it on every
delete, so a creation reads one row however many keys the tenant has, and an
expired key counts until collection deletes it.

A release reads stored grants as it reads stored trust rules: it ignores
operations that it does not know and drops a grant with no operation left. A
key's grants are unreadable when no grant remains, or when a grant has a type or
a binding that the release does not know, which can happen after a rollback.
Such a key stays stored and inert: it fails verification, and only a wildcard
holder sees it in a listing, under `unreadableAccessKeys`, or deletes it by id.
It works again once a release that can read its grants is deployed.

A request authenticated with an access key can create a key below it, with the
same root identity and rule, and can delete itself and its descendants without
`access-key:delete`. A replayed refresh token of the session above the key does
not stop this: the key can still create keys until `session revoke` deletes it
with every other key below the session.

Interactive refresh credentials contain a versioned, tenant-bound identity and
maximum grant set. Their complete opaque value is authenticated against the
member's stored hash before any claims enter policy selection. Each refresh
re-evaluates current trust policy and its current preferred identity tier. The
response preserves or narrows the credential's authority and its original 30-day
deadline. Rule IDs are not session dependencies.

Version 2 credentials encrypt the identity and grant set with AES-GCM, under a
key that HKDF derives from `PUSH_ID_SIGNING_KEY`, the tenant and the member, so
a client cannot read them. The server still accepts version 1 credentials, which
contain both as readable JSON, but every rotation issues version 2. Changing
`PUSH_ID_SIGNING_KEY` therefore ends every version 2 session. A tenant access
token issued before the change can no longer create access keys, because its
identity no longer opens. Such a token expires within 15 minutes.

`refresh_session_family` records the active member, generation and timestamps.
It also records who the family belongs to: the verified issuer and subject, and
the trust rule that issued its latest access token when a single rule covers
that token. A family created before migration `0073_refresh_family_owner` has an
unknown owner until its next rotation.

`refresh_session_member` records credential hashes and replay metadata. A spent
member briefly includes an encrypted successor credential so a retry can recover
an explicitly narrowed successor, even when the retry omits the grant field. The
grace window remains one minute. Indexed bounded maintenance clears expired
envelopes; physical ciphertext removal occurs when maintenance runs. Existing
legacy refresh tables receive no new sessions and are retired in bounded pages.

A client revokes a refresh token with an RFC 7009 request to
`POST /t/<tenant>/revoke`. The tenant's authorisation-server metadata advertises
it as `revocation_endpoint`. A refresh credential that authenticates against its
member's stored hash revokes its whole family, and a spent member's credential
does the same. A cupboard access token receives `unsupported_token_type`. Every
other token receives the same empty 200 response, so the response does not show
whether the token existed. The Worker refuses other writes to a suspended
tenant, but it still forwards `/revoke` to the tenant object, so a session
revoked during a suspension stays revoked when the tenant resumes.

The control plane issues and revokes operator refresh tokens in the same way, at
`POST /token` and `POST /revoke` on the deployment URL. An exchange whose
verified audience is the deployment URL, as for a CI job, gets no refresh token.
The families are in D1, in `control_refresh_session_family` and
`control_refresh_session_member`. A control credential has the purpose
`cupboard-control-refresh` and no tenant. HKDF derives its keys from
`CONTROL_KEY_WRAP_SECRET`, which the tenant Worker never has, with `info` labels
of their own. A tenant credential therefore never authenticates at the control
plane, and a control credential never authenticates at a tenant.

D1 has no interactive transactions, so a rotation is one batch. Its first
statement moves the family to the successor only while the presented member is
still active, and the other statements apply only once the successor is active.
When another rotation has won, the batch changes nothing and the request takes
the retry path. The control plane cannot evaluate its trust rules inside the
batch, so it evaluates them again after the batch and revokes the family when
they no longer select the identity. Each cron tick deletes expired families and
clears expired successor envelopes, a bounded page at a time.

A client can also exchange a cupboard access token for one with fewer grants.

The tenant token endpoint implements
`urn:cupboard:params:oauth:grant-type:plan-archive` for GitHub Actions,
including enterprise-specific issuers on GitHub.com and GHE.com. Both issue and
redemption select the ordinary push upload actions for the exact destination
cache against the current OIDC trust policy. The tenant stores a fresh
post-quantum hybrid (ML-KEM-768 + X25519) identity, an opaque random ticket, the
run binding and the expiry in `plan_archive_identity`. The binding includes the
tenant and its issuer, the verified GitHub issuer, owner and repository IDs, run
ID, job workflow ref and SHA, and cache. A retry in the same run can redeem the
ticket.

The tenant logs issuance after committing the identity and before scheduling
maintenance. Issuance, release and failed redemption attempts with a valid
request format include the first 16 hexadecimal digits of the ticket's SHA-256
digest. Issuance and release also record the trust rule ID or the IDs of the
rules that jointly permitted the upload.

The plan receives the public recipient. GitHub retains the encrypted artifact
for one day. The expiry index schedules tenant maintenance, which deletes due
identities in bounded batches. A redemption at or after the 24-hour deadline
deletes the row and fails. A deployment secret cannot regenerate a deleted
identity. Cloudflare account controllers and code running in the tenant Durable
Object can restore a previous database state for 30 days through [point-in-time
recovery][plan-archive-pitr].

[plan-archive-pitr]:
  https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api

CI read acquisition uses the extension grant
`urn:cupboard:params:oauth:grant-type:read-access` at the tenant token endpoint.
The request contains an external ID token and a bounded `read_resources` array
with up to sixteen distinct resources, including at most one reuse view. The
server converts current resource state into exact read requirements and uses the
same grant composer as ordinary external OIDC exchange. The composer combines
authority across matching rules in the preferred identity tier. Public resources
need no content-read grant. Existing private resources require content-read; an
absent cache accepts scoped metadata authority, which publication grants already
imply. The read response includes access and priority facts for setup
validation. Acquisition never creates a cache. Ordinary token exchange keeps its
strict requested-grant semantics.

Malformed `read_resources` returns `invalid_request`. A valid request without
matching authority returns `invalid_authorization_details` and identifies the
requested resources and missing read actions. The refusal does not list other
private resources. Every required action must be covered by an eligible trust
rule. The composer cannot fall back to a less specific identity tier. Cold
content-read and negotiation-hint authentication initialise the tenant before
accessing local state. While a local migration is pending, the Worker returns a
retryable 503 with `Retry-After: 1` and `Cache-Control: no-store`.

Read acquisition always issues a 15-minute token without a refresh token,
including metadata-only and zero-authority results. Request-time checks still
apply after visibility or lifecycle changes. Metadata authority authorises an
absence response only while the addressed cache is absent or deleted.

For a control token, `POST /token` on the bare host works the same way, but
matches against the control-plane trust rules in D1's `control_trust` table. It
issues a token that lasts 10 minutes, signed with the current control key.

`POST /signup` makes the first caller who presents the deployment's claim secret
the admin, the first operator. `cupboard init` sets the secret on the control
Worker, as `CUPBOARD_SIGNUP_SECRET`, only for the claim, and removes it
afterwards. The caller also presents an ID token from any OIDC issuer. The
Worker checks the secret before it decodes the token, so a caller without the
secret can't make it fetch anything from an issuer. In one D1 batch, it records
the admin in `global_admin` and creates the control trust rule `signup`, which
pins the token's issuer, subject and audience. The response also contains a
control session for the admin, which the Worker issues through that rule in the
same way as `POST /token`. Signup consumes a nonce-bound ID token, so the CLI
caches this session and does not present the token at `POST /token`. Anyone else
who tries to claim the deployment afterwards is refused. With
`CUPBOARD_LOCAL_DEV` set, the issuer can be a loopback HTTP address, but the
claim still needs the secret.

The CLI gets ID tokens by signing in through the browser, using PKCE with a
loopback redirect. With `--headless`, it also accepts the redirect URL that the
user pastes from a browser on another machine. By default it uses Cloudflare's
OIDC issuer. CI jobs use the OIDC token that their CI platform gives them.

## Keys and secrets

[Where keys and secrets are kept](../security.md#where-keys-and-secrets-are-kept)
lists every key and secret, and how each is protected. In the code:

- Control signing keys are Ed25519 keys in D1's `control_auth_key` table. Each
  private JWK is wrapped with AES-256-GCM under `CONTROL_KEY_WRAP_SECRET`.
- Each tenant's narinfo signing keys and access-token keys are plain JWKs in the
  tenant object's SQLite, in the `signing_key` and `auth_key` tables.
- Access keys are stored in the tenant object's SQLite as the SHA-256 hash of
  each secret. The server generates each secret from 32 random bytes.

Tenant administrators can rotate signing keys and access-token keys through the
admin API. When a signing key is rotated, the existing narinfos are re-signed in
bounded batches, and their cached copies are purged, before the rotation
completes.

## Keeping tenants apart

Each tenant is isolated from the others in these ways:

- A tenant's narinfos, keys, trust rules, roots and tokens all live in its own
  Durable Object.
- A tenant's tokens contain its own issuer and audience. Another tenant rejects
  them.
- If an object has no stored identity, it refuses to serve anything. It doesn't
  fall back to a default issuer.
- Each tenant signs narinfos with its own key. A Nix client that trusts one
  tenant doesn't trust another tenant's narinfos.

D1 and R2 are different. Every tenant's object binds the same database and the
same bucket, so the bindings don't keep tenants apart. The code does. Tenants
can't run code of their own.

### Deduplication, and what it could reveal

cupboard stores the bytes of each NAR once, under its NAR hash, however many
tenants publish it. This could let one tenant find out whether another tenant
has stored a particular NAR. cupboard is designed to avoid that:

- When the object decides between `commit` and `upload` during a push, it only
  looks at NARs that the pushing tenant already refers to. It never checks
  whether the NAR exists anywhere else. So a tenant that doesn't refer to a NAR
  is told to upload it, even if another tenant has already stored it.
- The upload is verified first. Only then is it matched to the existing copy.
- A NAR read is only allowed if the reading cache itself refers to the NAR.

NAR, narinfo and attestation bundle responses don't include the upload time of
an R2 object. Their only validator is the `ETag`, which is the MD5 of the stored
bytes.

Some signals remain:

- After uploading, a NAR that already exists may become available to download
  sooner than a new one would. A mode that makes every new reference wait the
  same length of time is listed as a future feature.
- When a NAR already exists, a later publisher's narinfo and NAR reads use the
  stored object's encoding. Its `FileHash`, `FileSize`, `ETag` and
  `Content-Length` can differ from the publisher's own upload.
- The NAR URL contains the incarnation number of the shared object, which can
  show that the NAR was stored before.

## The admin API

The JSON admin APIs are contract-first. Every procedure is declared exactly
once, in `packages/protocol/src/contract`, with its method, path, input, output,
errors and the grant that it requires.

The server implements the contract with oRPC, in `packages/server/src/orpc`.
Control-plane procedures are served under `/control/` by the control Worker.
Tenant procedures are served by the tenant's Durable Object. The CLI builds its
clients from the same contract. Both sides validate responses at runtime.

Every request is authorised as a principal: an access token, an access key, or
the public principal of a request without a valid credential. One authoriser,
`authoriseRequest` in `orpc/authorise.ts`, allows an operation when the
principal's grants, together with the public grants of the resource, cover it. A
public cache grants `cache:content-read` and a public reuse view grants
`view:content-read`. The only admin procedure that these grants can authorise is
`buildInputs.read`, which is a GET. The handlers therefore refuse a public
principal that sends a request body before they read the body.

Before authentication, `admitContractRequest` in `orpc/contract-request.ts`
refuses a request that a browser sent from another site, judged by
`Sec-Fetch-Site` or, without it, by `Origin`, with status 403. It refuses a
request body with any media type other than `application/json` with status 415.
The oRPC handler would otherwise parse a form body, which an HTML form on
another site can send without a CORS preflight. The commit WebSocket upgrade
applies the same cross-site check.

All routing uses Hono:

- `routing/handler.ts` for the control Worker;
- `control/control-app.ts` for the control surface;
- `do/server.ts` for the tenant's Durable Object.

A cache's read probes are a third contract, `readContract`, which the control
Worker serves. A reuse view's read probes are a fourth, `reuseViewReadContract`,
which the tenant object serves. A few endpoints handle raw requests outside the
contracts: the OAuth endpoints, the Nix binary-cache protocol, the commit
WebSocket, endpoints that stream objects, and the GitHub webhook. GitHub is the
webhook's client, and its signature covers the raw body bytes.

A refusal that the client can retry has its delay in `Retry-After`. The admin
APIs also put the delay in the error's `data.retryAfterSeconds`, unless the
error is a contract error with data of its own. The CLI's transport retries a
replay-safe request after the delay, up to five seconds, and the CLI's error
message gives the delay. Drizzle wraps an error that the D1 binding throws
during a query in an error of its own, and the server classifies the typed error
inside that wrapper. A D1 call that misses its deadline therefore produces a 503
with `Retry-After: 5`, whether or not Drizzle made the call.

## Deployments and upgrades

`cupboard deploy` is another name for `cupboard init`. It creates any missing
resources, finding them by name. It then applies the D1 migrations, uploads both
Workers, and records the deployment's progress in D1. On a deployment that has
an admin, it first checks an admin token against the control Worker.
[Upgrading](../operator/upgrading.md) describes this from an operator's point of
view.

### Schema transitions

A **schema transition** is a group of D1 migrations in two parts. The expand
migrations add schema. Every build that can still be deployed or rolled back to
must be able to run against the expanded schema, not only the preceding build.
After a skip-level upgrade, such as one from v0.0.33, the deployed build is
older than the preceding release, and a rollback can cross two releases. The
contract migrations remove what the preceding build reads, and run once both
Workers' deployments send all traffic to the new build.

The transitions are listed in order in `schemaTransitions` in
`@cupboard/protocol/deployment`. Each transition applies to one D1 database:
`CUPBOARD_DB`, or the binding in its `database` field. Every migration file of a
database belongs to exactly one of that database's transitions. For each
database, concatenating each transition's expand then contract migrations, in
list order, must give the database's migration files in name order. The deploy
stops with an error when the artifact's files don't match the transitions. Once
a release has shipped a transition, its migration lists don't change, and a new
migration goes in a new transition.

The deploy runs the transitions of `CONTROL_DB` first, then those of
`CUPBOARD_DB`. On an existing deployment, it applies a database's expand
migrations before the upload and its contract migrations after the upload, each
in list order. A migration that must run after an earlier transition's contract
migrations can go in one of two places:

- In the expand migrations of a dependent transition. The migration runs before
  the upload, but the deploy is blocked until the earlier transition is
  complete, as described below. `blob-reference-read-authority` uses this form.
- In the contract migrations of a later independent transition. The migration
  never blocks a deploy, but runs only after the upload.
  `attestation-path-index` and `attestation-digest-index` use this form.

Six transitions of `CUPBOARD_DB` have contract migrations. On an existing
deployment, the deploy applies their contract migrations in this order. (On a
fresh deployment, it applies `0043` before the upload and `0042` after it.)

1. `cache-identity`: migrations `0000` to `0027` are its expand migrations and
   `0028` to `0030` its contract migrations. Its expand migrations include the
   base schema (`0000` to `0019`), because no transition comes before it. Its
   contract step is local step 4.
2. `attestation-path-index`: migration `0032` adds an index on `attestation_ref`
   by tenant, store path and generation, which attestation inheritance searches.
   It has no expand migrations and no contract step, and `0032` is its contract
   migration. Migration `0028`, a contract migration of `cache-identity`,
   rebuilds `attestation_ref` and drops every index that it doesn't recreate, so
   the index must be created after it. The deploy applies `0032` after the
   upload, once both Workers serve the new build, and the inheritance lookup
   scans `attestation_ref` until then.
3. `blob-reference-read-authority`: expand migration `0035` adds
   `path_read_revocation`, the `readable` columns, and read-only aliases under
   the `_storage` names. Contract migration `0036` renames the physical tables
   to those names and replaces the old names with views, as [The tenant
   Worker][the-tenant-worker] describes.
4. `control-database-split`: expand migration `0041` creates
   `control_database_split` and triggers that refuse writes to the control
   tables once the split has started. Before contract migration `0042` runs, the
   deploy copies the control tables to `CONTROL_DB` and has the control Worker
   validate the wrapped signing keys. Migration `0042` then checks that the copy
   has finished and drops the control tables from `CUPBOARD_DB`. The transition
   sets `contractAfterUpload`, so its contract migration runs after the upload
   even on a fresh deployment. See [Control database
   cutover][control-database-cutover].
5. `attestation-digest-index`: contract migration `0043` replaces the index on
   `attestation_ref_storage` by digest with one by digest and tenant. The table
   has that name only after `0036`, and an independent transition's expand
   migrations can run before `0036`. The migration is therefore a contract
   migration, and its place in the list puts it after `0036`.
6. `static-read-credential-retirement`: contract migration `0045` clears the
   static read credentials: the verifier columns of `tenant` and every row of
   `tenant_cache_read_credential`. The preceding build still accepts these
   credentials, so the migration runs only once the new build serves all
   traffic. It keeps the columns and the table, because a restored preceding
   Worker still selects them, and a later release drops them.

[the-tenant-worker]: #the-tenant-worker

Every other transition has no contract migrations and no contract step, so it is
complete as soon as its expand migrations run. In `CUPBOARD_DB` these are:

- `deployment-transitions`: `0031` creates the `deployment_transition` table.
- `local-step-attempts`: `0033` adds the columns of the `tenant` table that
  record each tenant's last attempt at its local-step work.
- `publication-identity`: `0034` creates the `publication` table, which records
  the upload that committed each NAR reference. The deploy can apply this expand
  migration before the `cache-identity` contract migrations, which rebuild the
  reference table and keep only the columns that they recreate. A column added
  to the reference table would be lost, so upload ownership uses a separate
  table.
- `tenant-retry-clock`: `0037` adds two columns and two triggers to `tenant`.
  The triggers measure how long each tenant has been active.
- `tenant-schema-progress`: `0038` adds `local_schema_version` and
  `local_schema_migration` to `tenant`.
- `control-refresh-sessions`: `0039` creates the control plane's refresh-session
  tables.
- `control-subject-nonces`: `0040` creates `control_consumed_subject_nonce`.
- `backfill-purge-pace`: `0044` creates `backfill_purge_pace` and its one row.

`CONTROL_DB` has one transition, `control-database-initial`. Its migration,
`0000` in `packages/server/drizzle-control-d1`, creates the control database's
tables.

A transition is **independent** when its expand migrations don't depend on the
contract migrations of the transitions before it and don't change existing rows.
Once every earlier transition has expanded, the deploy may apply an independent
transition's expand migrations before the earlier transitions' contract
migrations. A transition that isn't independent is **dependent**, and can only
expand once every earlier transition is complete, unless it declares its
contract prerequisites in `expandAfter`. With that declaration, the listed
transitions must be complete and every earlier transition must have expanded.
The `blob-reference-read-authority` expansion requires the contracted
`cache-identity` schema, but does not require the new attestation index to be
created first. Migration `0035` therefore expands before the upload on a v0.0.35
deployment whose identity transition is contracted. After the upload, `0032`
creates the index before `0036` renames the indexed table to
`attestation_ref_storage`. A deployment with incomplete cache identity still
requires an earlier release to complete that transition. Without the required
contracts, the expand migrations could run only after the upload, and the new
Workers would run without them until then. Every transition after
`cache-identity` except `blob-reference-read-authority` is independent, so its
expansion does not require cache identity to be complete. A later release that
adds a dependent transition can be blocked, and its error lists the releases
that complete the earlier transition, aren't older than the deployed release,
and don't include the later transition. A fresh deployment is never blocked,
because the deploy doesn't check for a blocked transition on a fresh database.

The `deployment_transition` table has one row for each transition that the
deploy has started. The state is `expanded` once the transition's expand
migrations are applied, and `complete` once its contract migrations are applied
too, or immediately for a transition with no contract migrations and no contract
step. The row's `contracted_at` records when the deploy started the contract
migrations. The deploy sets it before the first of them runs, so a run that
stops part-way still leaves it set. It stays empty for a transition without
contract migrations. A transition with no row is **pending**. The deploy creates
the table with `CREATE TABLE IF NOT EXISTS` once its checks pass, before it
applies the first migration, because it records `cache-identity` before it
applies migration `0031`. Recorded states only rise: a rerun can't lower
`complete` to `expanded`, and repeating a state keeps its timestamp.

When the deploy reads the states, it reconciles them with the `deployment_phase`
row that v0.0.34 and v0.0.35 wrote. `contracted` means that `cache-identity` is
complete, and `native-reads` means that it has at least expanded. Released
builds only recorded these two names. Development builds between releases also
recorded `current` and `expanded`, which don't show that the expand migrations
ran, so the deploy ignores any other name. The deploy writes the row for
`cache-identity`, because v0.0.34 and v0.0.35 read it: `native-reads` once every
active or suspended tenant has recorded local step 4, and `contracted` once the
contract migrations have run. If a run stops after it records `cache-identity`
complete and before it writes `contracted`, the next run writes `contracted`.
The deploy also corrects a row with the wrong local step, replaces a phase name
that no release wrote, and creates the table again if a later release dropped
it. The Workers of the current build don't read the row.

### One deploy run

One `cupboard init` run applies each database's transitions in list order,
`CONTROL_DB` first, in each of these steps:

1. Read the recorded states, before applying a migration or uploading a Worker,
   and stop with an error in any of these cases:
   - a row with a transition ID or state that the build doesn't define;
   - an artifact whose migrations don't match the transitions;
   - a migration file whose digest differs from the digest recorded when it was
     applied, including a migration of a complete transition;
   - a transition recorded as complete although one of its migrations is missing
     from `d1_migrations`;
   - a transition whose required earlier contracts are incomplete. Without
     `expandAfter` or `independent`, every earlier contract is required.

   One kind of row doesn't stop the deploy: a row that a later release wrote for
   its own transition, in state `expanded` or `complete`, with `contracted_at`
   empty. See
   [Deploying an older release over a newer one](../operator/upgrading.md#deploying-an-older-release-over-a-newer-one).

   The deploy shows the plan first. When the plan shows a blocked transition,
   the review menu offers only changes to the plan and Cancel. On Cancel, or
   with `--yes`, the command stops with the blocking error before it creates any
   Cloudflare resource or R2 key.

2. Before the upload, on a fresh deployment, apply every transition's expand and
   contract migrations and record each transition complete. The exception is a
   transition with `contractAfterUpload`: it is recorded `expanded`, and its
   contract migrations run in step 5. A deployment is fresh when `CUPBOARD_DB`
   has no `tenant` table, or when the table has no rows and neither Worker
   script exists. A first deploy that stops before the upload leaves one of
   those states. No Workers of an earlier build use such a database, and it has
   no tenants to wake.
3. Before the upload, otherwise, apply the expand migrations of every transition
   that isn't complete and record it `expanded`. A transition with no contract
   migrations and no contract step is complete immediately.
4. Upload both Workers and configure their triggers and secrets.
5. After the upload, read the states again and repeat the checks on the applied
   migrations. Then check once that each Worker's deployment sends all traffic
   to one version and that both Workers report the new build. This check runs on
   every deploy, including one on which every transition is complete. Then, for
   each transition that isn't complete, wake the active or suspended tenants and
   wait until every one has recorded the transition's contract step (see
   [Local steps](#local-steps)). For `cache-identity` only, write `native-reads`
   to the `deployment_phase` row. Then apply the contract migrations and record
   the transition `complete`.
6. Check server readiness after every upload, wake pending tenants and wait
   until they have completed the required schema and data work.

A failed serving check, or tenants that haven't recorded the contract step, stop
the run in step 5. The contract migrations of the incomplete transition stay
unapplied, and that transition stays `expanded`. The error lists the Workers, or
a sample of the tenants below the contract step. If step 6 fails, the contract
migrations have already been applied and recorded. A wait stops with an error
once ten minutes have passed since its wake and no pending tenant is classified
as working. Tenant objects that are making progress continue after it stops.

There is no elapsed-time delay and no second deploy that only applies contract
migrations. The
[Workers deployments API](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/)
reports the configured traffic allocation, not whether every old invocation has
finished. A
[Durable Object code deployment](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)
restarts its objects. An old in-flight request is stopped when it next touches
object storage, and WebSockets are closed. Old Worker HTTP requests can
continue. The contracted D1 schema rejects their references to removed columns,
and the grant migration installs triggers that reject writes in the old grant
format. Those requests can fail during the transition and must retry against the
new build.

### Local steps

Each tenant's Durable Object also has its own data to migrate. It records how
far it has got as its **local step**: a number that shows which per-object data
migrations it has applied. A transition's **contract step** is the local step
that every active or suspended tenant must record before the deploy applies the
transition's contract migrations. The **required local step** is the local step
that every active or suspended tenant must reach now: the contract step of the
first incomplete transition that has one, or otherwise the build's final step.
Until the deploy records `cache-identity` complete, an object can report at most
step 4, so the required local step is 4 until then. Once `cache-identity` is
complete, the required local step is never below 5, even while a later
transition with a lower contract step is incomplete.

The tenant row records the local step, which the object never lowers, and three
columns that describe the object's last attempt at its local-step work:
`local_step_attempted_at`, `local_step_progressed_at` and `local_step_error`.
Migration `0033` adds them.

Migration `0038` adds `local_schema_version` and `local_schema_migration`. The
version is the highest journal index of the tenant schema that the object has
completed. The object reports this version once per schema upgrade and never
lowers a newer receipt. Readiness requires both the current schema and the
required data step, so adding a schema migration does not require a new
local-step number. Pending schema pages report their migration, stage and cursor
alongside the attempt times. A pending migration schedules an alarm from every
initialisation trigger, including HTTP requests and RPC calls.

A wake starts an object's local-step work, and the object then continues by
itself on its alarm:

1. `localStep.wake` adds a `local-step` job to the maintenance queue for the
   pending tenants that are stalled or unwoken (see below), with up to 20
   tenants in each job. Every cron tick adds the same jobs, which covers a lost
   message and an object that has stopped.
2. The queue consumer calls the object of each listed tenant that is still
   pending, four at a time. The object stores the requested step, sets its alarm
   and runs one page of the work.
3. The object runs further pages on its alarm. After a page that made progress,
   the next page runs at once. After a page that made no progress or failed, the
   next page runs 30 seconds later, after the maintenance retry delay.
4. The object stops once it has recorded the requested step, or once no page has
   made progress for ten minutes. The next wake starts it again, so with the
   default hourly cron trigger an object that has stopped retries for ten
   minutes each hour. When the object finds that its tenant row already records
   the requested step, it still completes and reports any outstanding schema
   migrations before skipping the data page.

A page is one bounded interval of the object's schema migrations, or one bounded
call of its data work. A page made progress when it recorded a higher step,
projected, moved or rewrote an item, saved a cursor, or committed migration
work. Recording a step that the tenant already had isn't progress. After such a
recording, the cursor saves of the restarted projection and object moves aren't
progress either, until a wake asks for a higher step.

The object writes each attempt to its tenant row: when the page ran, a summary
of its error or none, and the time of the page when it made progress. It always
writes a failed page, a page without progress and a page that records a step.
After it writes a page that made progress and left work to do, it skips the
writes of further such pages for 30 seconds, so the recorded progress can be up
to 30 seconds old. The object keeps that interval in memory, so after a failed
page, a page without progress, a recorded step or a restart, the next page that
made progress is written at once. A page that records the requested step clears
the attempt time, because the object has no work left, so a tenant that a later
required step leaves pending reads as unwoken until a wake reaches it. When the
object stops after ten minutes of pages that made no progress and didn't fail,
it records the error `gave up after 10 minutes without progress`. When a wake
fails, or finds that the control plane never configured the object, the queue
consumer writes the error, unless the row's attempt time has changed since the
consumer read it before the wake.

`localStep.status` counts the active or suspended tenants that have completed
the required data step and tenant schema, and puts each pending tenant in one
class, measured over the ten minutes before the request. A tenant is **unwoken**
when no attempt at the outstanding work has been made in those ten minutes and
the last attempt didn't fail. Otherwise its object has attempted the work, and
the tenant is:

- **working**, when its last progress is within the ten minutes, even if its
  last attempt failed, or when it hasn't made progress yet and hasn't failed;
- **stalled**, when its last progress is older than ten minutes, or when it
  hasn't made progress and its last attempt failed.

The status lists up to 20 stalled tenants in `stalledSample`, each with the time
of its last attempt, its last progress and its error, and up to 20 unwoken
tenants in `unwokenSample`, with the time of their last attempt. It also lists
up to 20 working tenants in `workingSample`, with their last attempt, last
progress and any pending schema migration. Both `localStep.status` and
`localStep.wake` report the required local step as `required`; the status also
reports the build's `current` step, and the wake reports how many tenants are
pending and how many it `enqueued`. The wake and the cron trigger select tenants
with outstanding schema or data work.

The deploy, and `cupboard deployment resume`, call `localStep.wake` once and
then read `localStep.status` every five seconds until no tenant is pending, with
no limit on the number of reads. They stop with an error once no pending tenant
is working and ten minutes have passed since the wake. The error lists the
stalled tenants with their errors, and the unwoken tenants. The tenant objects
don't depend on the deploy: an object that is making progress continues after
the deploy stops or is interrupted, and an object that has stopped waits for the
next wake.

This build defines five local steps:

- Step 1 projects missing lifecycle rows into D1, at most 36 caches per page.
  The local schema migrations reconcile registrations and fill identity columns
  before the local contraction.
- Step 2 moves private-cache objects off their old `private/` keys.
- Step 3 moves objects from later cache generations onto keys that include the
  generation. Steps 2 and 3 each move at most 100 objects per page. A path whose
  object hasn't reached its generation key returns 404 until the move, or a new
  push, makes it available at that key.
- Step 4 imports legacy retention and grace policies in bounded batches. Cache
  retention edits are refused while that import is pending. The policy list and
  removal procedures stay available, to recover from an import that exceeds its
  supported rule bound.
- Step 5 rewrites stored trust rules and refresh-token grants once D1 records
  `cache-identity` complete. A page rewrites at most 100 rules and 100 families.
  Completion enables local database triggers that reject the old format.

Each object caches its reading of the transition states for one minute, so the
grant rewrite at local step 5 reads them again before it starts.

### Stored cache grants

A stored cache grant identifies its cache in one of two formats. A **selector
grant** uses `_default` for the default cache, the cache's name for a public
cache, and `_private-<name>` for a private cache. A **scope grant** identifies
the default cache or a named cache whatever its access. A trust rule's grant can
contain a template. Legacy refresh-token families contain the concrete caches
that were granted. This build reads both stored formats while retiring those
legacy records. New refresh authority is client-contained and uses scope grants.

Until the `cache-identity` transition is complete, new stored trust grants use
the selector format, so that the previous release can read them. A grant for a
named cache whose access is known uses the selector for that access. A template,
or a name whose access isn't known yet, gets both the public and the private
selector, and current readers combine them into one grant. cupboard refuses to
change a cache's access until `cache-identity` is complete, so an existing
selector keeps its meaning for the whole transition.

The control plane can't look up a tenant cache's access, so it stores every
named-cache grant with both selectors. When a template is too long to take the
private selector's prefix, adding the rule returns
`CACHE_GRANT_MIGRATION_PENDING` (409) until the deployment is complete.

The `cache-identity` contract migrations rewrite `control_trust` in the scope
format, and local step 5 rewrites each tenant's `oidc_trust` and
`refresh_token_family`. A grant that was prepared before a tenant finished that
rewrite is checked again just before it's written, and converted if needed.
Database triggers then enforce the scope format.

### Checking the migrations

`pnpm check:migrations` checks each D1 binding in the two Wrangler
configurations separately, with the migration directory and transitions of the
binding's database. It runs the migrations in SQLite in memory. For each
database it fails when:

- the drizzle journal lists the migrations in a different order from their
  names;
- a transition's contract migrations don't sort after its expand migrations;
- the transitions don't list the migration files in name order;
- a migration fails to apply in name order from an empty database.

Then, for each N from zero to one less than the number of transitions, it takes
a deployment whose first N transitions are complete and whose later ones are
pending. It replays the migrations in the order that the deploy would apply
them, and fails if that order fails to apply or produces a different schema from
name order. It skips an order that the deploy would refuse because a transition
is blocked, and an order that equals name order. For `CUPBOARD_DB`, the check
records a finished control-database copy before migration `0042`, because the
deploy copies the control tables before that migration runs.

The check compares schemas, not rows. It doesn't replay two kinds of order:

- A fresh deployment's order. The check models only existing deployments, so it
  never replays a fresh deployment in which `0043` runs before the upload and
  `0042`, a `contractAfterUpload` migration, after it.
- An order after an interrupted deploy. Suppose an independent transition has
  contract migrations, and a deploy expands it before an earlier transition's
  contract migrations run and then stops. If a later release adds another
  transition before that transition completes, the later deploy applies the
  files in an order that the check doesn't replay.

### Rollbacks

Rolling back the Workers doesn't roll back the data. A tenant that has
initialised under a build has already contracted its own SQLite schema, even if
D1 hasn't yet recorded the transition complete. The `cache-identity` expand
migrations keep both cache representations and mirror inserts from either
writer, and its contract migrations remove that compatibility. The tenant Worker
upload is therefore the point after which a rollback can't recover: after an
object contracts its SQLite schema, complete the deployment to recover.

Every earlier build refuses a tenant that has applied migration 0084, 0085, 0088
or 0097, because the migrator records each with the `verified-contraction`
state. The [root incarnations][root-incarnations] section explains 0084
and 0085. After 0088, the narinfo insert barrier marks paths that nothing
retains, and the empty-cache guard of an earlier build counts any marked path
with a narinfo row, so that build could empty a cache whose roots were all
removed. See [collection scans][collection-scans].

Migration 0097 adds a `has_attestations` column to `narinfo` and
`narinfo_deletion`. A commit queues attestation inheritance for a path only when
one of these rows shows that a source cache may have attestations for the same
store path and NAR, or when a source cache still waits for its own inheritance
of them. The tenant object sets the column before it files an attestation
reference in D1. An earlier build files references without setting it, and a
later commit would then not inherit those attestations.

Migration 0096 replaced the tenant table `retention_grace_by_deadline` with the
index `retention_grace_cache_deadline_idx` on `retention_grace`. Releases up to
v0.0.57 read the table, and refuse to collect unless triggers with its three
trigger names exist. The migration therefore creates a view of `retention_grace`
under the table's name, with three triggers on the view that do nothing. This
build uses neither the view nor its triggers. They can be dropped once no
supported rollback target reads them.

[root-incarnations]: #root-incarnations
[collection-scans]: #collection-scans

The tenant objects and the control-plane trust gate ignore a
`deployment_transition` row with an unknown transition ID, and count an unknown
state of a known transition as complete, because a later release may only add
states after `complete`. The `deployment.transitions` control procedure lists
every row that the build doesn't define under `unrecognised`.
