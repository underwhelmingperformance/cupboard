# Retention

With the default cache settings, retention roots and pins are permanent. A store
path stays in the cache while a root, pin or grace period keeps it. This page
explains how to choose retention settings and when garbage collection deletes
store paths.

## How retention works

Two things can keep a store path in a cache.

The first is a **retention root**. A root is a name, such as
`github:acme/app/main`, that points at one or more store paths in a cache. It
keeps those store paths, and everything that they depend on, until the root
expires or you point it at something else.

The second is the cache's **grace period**. This is a length of time, such as 24
hours, set on the cache. When a store path is published, or a root stops keeping
it, the grace period keeps it for that long even if no root refers to it. Caches
have no grace period unless you set one for the cache or configure [creation
defaults] before creating the cache.

[creation defaults]: ./caches.md#defaults-for-new-caches

A garbage collection runs regularly and deletes every store path that neither of
these is keeping.

Here's an example. You push each build of your `main` branch to the root
`github:acme/app/main`, in a cache with a 24-hour grace period:

1. You push build A. The root now points at A, so A is kept.
2. You push build B. The root now points at B instead. Nothing points at A any
   more, so the root has released A.
3. The grace period keeps A for another 24 hours, in case something still needs
   it.
4. After that, the next garbage collection deletes A. B stays until you replace
   it too.

## Choosing settings

| You want to                                | Do this                                                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Keep a branch's latest build indefinitely  | Push to a root with the branch in its name, with `--permanent`. Each push replaces the previous build. |
| Keep every release                         | Push each release to its own permanent root.                                                           |
| Let short-lived builds expire              | Give the cache a default root TTL: `cupboard cache set-root-ttl <url> <cache> --root-ttl 14d`.         |
| Let CI jobs pass store paths to each other | Give the cache a grace period, or use a run root. The flake publish workflow uses a run root.          |
| Clean up a cache that you no longer need   | Remove it, or set it to [retire when it's empty](#retiring-empty-caches).                              |

Don't push with [`--no-retain`](#pins) to a cache that has no grace period.
`--no-retain` publishes the store paths without a root or pin, so nothing keeps
them, and the next garbage collection deletes them. A push without `--root` or
`--no-retain` still keeps its store paths with pins.

## Retention roots

A root belongs to one cache. A root's targets are the store paths that it points
at. A root keeps its targets and every store path that they depend on in the
same cache, so you only need to list the top-level store paths.

The easiest way to set a root is to push to it:

```sh
cupboard push https://cupboard.example.workers.dev/t/acme \
  --root github:acme/app/main ./result
```

### Naming roots

A root name can be from 1 to 256 characters long, and can't contain control
characters. By convention, the name says where the store paths came from, such
as `github:acme/app/main/x86_64-linux`.

Two caches can each have a root with the same name. They're separate roots and
don't affect each other.

### Replacing a root's targets

Setting a root replaces all of its targets. It doesn't add to them. Any store
path that was a target before, and isn't now, is released. If the cache has a
grace period, the grace period keeps the store path for a while. Otherwise
nothing keeps it. Shortly after the request, a background pass grants the old
targets their grace period and stops keeping them. Until then they stay kept.
The grace period still counts from the request.

Setting a root to the targets that it already has keeps those targets and
releases nothing, so it doesn't make the cache need
[garbage collection](#garbage-collection). Like any other write, it restarts the
root's TTL. In a cache that was closed and reopened, it also replaces the expiry
that the close gave the root, so the root retains its targets again.

Repeating a request therefore has the same result as sending it once, apart from
a later expiry and update time. The CLI sends a `root set` or `root ensure`
request again when the connection fails or the server responds with 429, 502,
503 or 504. If another writer changes the same root between two attempts, the
second attempt replaces that writer's targets, so a retried write is not an
exactly-once write.

One `root set` or `root ensure` request accepts at most 149 targets. Both
commands replace the complete target set, so use several roots if that set is
larger. Run roots grow through additive updates and have no total target limit.

A batched request, `POST <tenant URL>/roots/batch` or
`POST <tenant URL>/cache/<name>/roots/batch`, sets or ensures several different
roots at once. Each entry has an `action` of `set` or `ensure` and follows the
rules of that request, and the token needs `root:set` for every root in the
batch. A repeated batch has the same effect as a repeated single request.

One batch probes all of its targets within the subrequest budget of one request,
so a batch has a capacity of 149. Each entry uses one unit per target, and an
entry without targets uses one unit. The server refuses a batch over the
capacity with `ROOT_BATCH_LIMIT_EXCEEDED` and changes nothing, so split it
across several requests.

The response has one result per entry, in request order. The `status` of each
result reports what happened to that root:

- `retained`: the server wrote the root.
- `build-required`: the entry is an ensure, and the cache cannot serve every
  target. The root is unchanged, and `unavailable` lists the targets that the
  cache cannot serve.
- `targets-unavailable`: the entry is a set, and at least one target has no
  committed narinfo. The root is unchanged, and `unavailable` lists those
  targets.

An unchanged root does not stop the server from writing the other roots in the
batch. A 200 response therefore does not mean that every root was written, so
check the result of every entry.

A CLI command that sends batched root requests, such as `root ensure --plan`,
sends one request per root instead when the server has no batched request. It
also requests `root:set` for each root by name. The token request and the access
token both contain the grants. The token request sends them percent-encoded,
which can triple their size, and the token service accepts a request body of at
most 128 KiB. When the grants for every name would serialise to more than 32
KiB, the command therefore requests one grant for the roots' longest shared
prefix that ends with `/` instead. 32 KiB covers one full batch of roots with
names of about 130 characters. A prefix grant also covers other roots under the
prefix, and the trust rule must allow it.

### Managing roots directly

`cupboard root` lets you work with roots without pushing. The cache comes from
the URL that you give, such as
`https://cupboard.example.workers.dev/t/acme/cache/release`. Paths must be store
paths, not symlinks.

| Command                              | What it does                                                                                                                                                            |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `root set <url> <name> <path...>`    | Replaces the root's targets. Every store path must already be published to the cache.                                                                                   |
| `root ensure <url> <name> <path...>` | Sets the root only if the cache can serve every store path. Otherwise it reports which store paths the cache can't serve, and changes nothing. Either way, it succeeds. |
| `root ensure <url> --plan <file>`    | Ensures the root of every retained target in a publish plan, through batched requests. The publish workflow's plan step uses it.                                        |
| `root list <url> [cache]`            | Lists the roots, with how many targets each has and when it expires.                                                                                                    |
| `root targets <url> <name>`          | Lists a root's targets, and marks any that are missing.                                                                                                                 |
| `root targets <url> --plan <file>`   | Lists the targets of the root of every retained target in a publish plan, with one request per root and page. The publish workflow's plan step uses it.                 |
| `root remove <url> <name>`           | Removes the root, which releases its targets. In a script, add `--yes` to skip the confirmation.                                                                        |

### Pins

If you push without `--root`, cupboard still keeps the store paths that you
pushed. It gives each one a root of its own, called a **pin**. A pin's name is
`pin:<store-path hash>`.

Pins work like any other root. They follow `--ttl`, `--permanent` and the
cache's settings, and they show up in `cupboard root list`, where they can pile
up over time.

Store paths that were only pushed because `--closure` included them don't get
pins of their own. The pins on the store paths that you listed keep them.

To publish without any root or pin, use `--no-retain`. Only the cache's grace
period then keeps the store paths. A push from CI that uses `--github-oidc` must
use either `--root` or `--no-retain`.

### Run roots

In CI, one job often builds something that a later job in the same workflow run
needs. A **run root** collects everything that a CI run publishes, so later jobs
in that run can download it from the cache.

A run root behaves differently from an ordinary root:

- An ordinary root is replaced every time you write it. A run root only grows.
  Each push adds every store path that it publishes or finds already published.
- A later push can make a run root last longer, but never shorter. Once a push
  makes it permanent, it stays permanent.
- A run root has no limit on its number of targets.
- A push that finishes after garbage collection has removed its expired run
  root, or after the root has been removed, doesn't add its store paths to the
  root. The run's next push creates the root again.

```sh
cupboard push https://cupboard.example.workers.dev/t/acme \
  --root github:acme/app/main/x86_64-linux \
  --run-root github:acme/app/main/_cupboard-run/1234 --run-root-ttl 24h \
  ./result
```

A CI token needs the `attach` grant to add to a run root. See
[Trust rules](../ci/trust-rules.md#what-a-rule-can-grant). The flake publish
workflow uses a run root automatically, with a 24-hour TTL by default.

Run roots use `--run-root-ttl` or `--run-root-permanent` for their lifetime,
independently of the ordinary root or pins in the same push. If neither option
is supplied, the run root inherits the cache's root retention settings. A push
with a TTL keeps the run root until at least the TTL after the push, rounded up
to the next whole hour, so the push can keep it up to an hour longer than the
TTL. A run root that already lasts longer keeps its expiry, and a permanent run
root stays permanent.

## How long a root lasts

Each root is either permanent or has a TTL (time to live). A root with a TTL
expires that long after it was last written. For example, a root with a 14-day
TTL that you push to today expires in 14 days. If you push to it again next
week, it expires 14 days after that. Writing a root with a shorter TTL than
before can also bring its expiry forward.

### Choosing a root's lifetime when you push

Add `--ttl` or `--permanent` when you write the root:

```sh
cupboard push https://cupboard.example.workers.dev/t/acme \
  --root github:acme/app/pr-42 --ttl 14d ./result
```

A duration is one whole number followed by one unit: `s`, `m`, `h`, `d` or `w`.
For example, write `36h`, not `1d12h`. It can be from one second to 3,650 days.

### Setting a default for the cache

If you don't pass `--ttl` or `--permanent`, the root gets its lifetime from the
cache's settings. cupboard checks these in order:

1. A root-prefix override on the cache whose prefix matches the start of the
   root's name. If several match, the longest wins.
2. The cache's default root TTL.
3. If neither is set, the root is permanent.

To make roots in the `release` cache expire 14 days after they were last
written:

```sh
cupboard cache set-root-ttl https://cupboard.example.workers.dev/t/acme release \
  --root-ttl 14d
```

To keep roots whose names start with `github:acme/app/v` permanently, as an
exception:

```sh
cupboard cache set-root-ttl https://cupboard.example.workers.dev/t/acme release \
  --root-prefix github:acme/app/v --permanent
```

To remove that exception:

```sh
cupboard cache clear-root-ttl https://cupboard.example.workers.dev/t/acme release \
  --root-prefix github:acme/app/v
```

To make roots permanent by default again:

```sh
cupboard cache clear-root-ttl https://cupboard.example.workers.dev/t/acme release
```

Making roots permanent by default also cancels
[retirement](#retiring-empty-caches), if the cache was set to retire.

Some things to know about these settings:

- Prefixes are compared as plain text. So `github:acme/app/v` matches
  `github:acme/app/v1.2.3/...`, but it also matches `github:acme/app/very/...`.
- A cache can have up to 4,096 prefix overrides.
- Changing a cache's settings doesn't affect existing roots straight away. A
  root picks up the new settings the next time it's written.

### When an expired root disappears

The next garbage collection of the cache removes an expired root. That
collection can start once the root has expired and the [collection interval][]
has passed since the cache was last collected. The interval is six hours by
default. The first hourly job after that time usually queues the tenant. If
another cache in the tenant has an earlier root expiry or grace deadline, the
removal can wait up to one more interval. Until then, `cupboard root list` still
shows the root, marked as expired.

[collection interval]: ../operator/running.md#the-collection-interval

## Grace periods

A grace period keeps store paths for a set time, even when no root refers to
them. It's useful in two situations:

- A later CI job can pick up what an earlier job published, without the store
  paths being deleted in between.
- A store path that a root has released has time to be added to another root
  before it's deleted.

To give the `release` cache a 24-hour grace period:

```sh
cupboard cache set-grace https://cupboard.example.workers.dev/t/acme release \
  --grace 24h
```

A grace period can be `0s`.

When a cache has a grace period, each store path is kept until that much time
has passed since the most recent of these events:

- It was published to the cache, with or without a root.
- A push found it already published.
- `cupboard confirm` confirmed it.
- A root released it, because the root was replaced, removed or expired. For an
  expired root, the grace period starts from when the root expired.

For the first three events, cupboard rounds the deadline up to the next whole
hour, so a store path can be kept for up to an hour longer than the grace
period. Two pushes set the same deadline when their times plus the grace period
fall in the same clock hour. With a 30-minute grace period, pushes at 00:20 and
00:40 set deadlines of 01:00 and 02:00.

A store path's grace deadline only ever moves later. The only way to remove the
path sooner is `cupboard delete`.

### Grace-managed caches

Garbage collection has a safety check. If nothing at all is being kept in a
cache, garbage collection doesn't delete anything, in case the retention
settings are wrong.

The check doesn't apply to a garbage collection that has just removed an expired
root from the cache. The root's expiry explains why nothing is kept, so the
collection deletes the store paths that the root kept.

Some caches are exempt from this check altogether. When a cache that has a grace
period, even `0s`, first publishes, confirms or releases a store path, cupboard
marks the cache as grace-managed. From then on, the safety check doesn't apply.
When the cache's last root expires and its last grace deadline passes, garbage
collection empties it.

The mark is permanent. `cupboard cache clear-grace` removes the grace period,
but not the mark. After that, store paths published without a root are deleted
at the next garbage collection. The only way to clear the mark is to remove the
cache.

`cupboard cache inspect` describes what happens to unretained paths. The
`Grace managed` flag appears only with `--debug`.

## Garbage collection

An hourly job queues up to 100 active tenants that are due for maintenance. A
tenant becomes due when its maintenance eligibility was last refreshed six hours
ago, or earlier when the collection interval of a cache that needs collection
ends. The next hourly job can queue the work, but a backlog, queue delivery or a
failed pass can delay collection. Suspended tenants aren't collected.

A cache needs collection when a change since its last collection can leave a
store path that nothing keeps, or when one of its roots expires or a grace
deadline passes. Publishing or deleting a store path, changing the targets of a
root, closing the cache and finishing an upload are such changes. Automatic
collection doesn't start on such a cache until the collection interval, six
hours by default, has passed since its last collection, and then waits for an
hourly job. A store path that nothing keeps any more can therefore stay for up
to the interval after the cache's last collection, and longer if the hourly job
is delayed. A new cache counts as collected when it's created.

A tenant administrator, or another caller with a grant for the `gc:run` action,
can request a collection through the admin API: `POST /gc` for the whole tenant,
or `POST /cache/<name>/gc` for one named cache. The request ignores the
collection interval and starts a new scan of every cache in its scope. It also
discards any scan in progress in that scope, so a request that arrives while a
large cache is being scanned starts that scan again. Discarding a scan takes the
same work for a cache of any size. The new scan deletes the discarded scan's
marks in bounded steps before it marks anything, and a finished scan deletes its
own marks in the same way.

For each cache, a garbage collection:

1. removes expired roots, which releases their targets
2. drops grace deadlines that have passed
3. marks every store path that a root or grace deadline keeps, following each
   store path's dependencies
4. deletes every store path that isn't marked, except ones that are still being
   uploaded

A store path that is first published to the cache while a garbage collection
marks or deletes store paths is kept by that collection, even if nothing keeps
it. The next garbage collection decides whether to keep it. A store path that is
first published earlier in a collection is decided by that collection like any
other store path. Publishing a store path that the cache already has does not
change either case.

Each cache is collected on its own. A store path kept in one cache doesn't keep
the same store path in another cache.

A NAR's bytes are deleted from storage only once no store path in any cache, in
any tenant, refers to them. This happens at least 70 minutes after the last
reference goes, and usually within a few hours. Deleting a store path from one
cache never removes bytes that another cache still serves.

### Build inputs

A store path can also list its build inputs: the store paths that its derivation
used when it was built, such as compilers, fetched sources and build tools. A
garbage collection that keeps a store path also keeps those of its build inputs
that are in the same cache, and follows their dependencies and build inputs in
turn. A build input that the cache doesn't have keeps nothing. If it's published
later, a kept store path that lists it keeps it from then on.

A client can send a store path's build inputs with the publication that adds the
store path to the cache. Publishing the store path again doesn't change them,
with one exception: when the cache has lost the store path's NAR, a publication
that uploads a different NAR replaces the store path, and its build inputs with
it.

A tenant administrator, or another caller with a grant for the
`build-inputs:record` action, can add build inputs to store paths that a cache
already has, through the admin API: `POST /build-inputs` for the default cache,
or `POST /cache/<name>/build-inputs` for a named cache. A request lists at most
128 store paths and 8,192 build inputs in total, with a version number for each
store path, and a larger request is refused with HTTP 413. The request adds the
build inputs to those that the store path already lists and never removes one,
and the store path keeps the higher of the two versions. A store path can list
at most 8,192 build inputs, in at most 1,000,000 bytes of JSON, and its
references and build inputs together can take at most 1,500,000 bytes of JSON.
The request leaves a store path unchanged when it would go over any of these
limits.

A request records at most 32,768 build inputs, counting both those that its
store paths already list and those that it adds. When the next store path would
go over that budget, the request stops, and that store path and every later one
are reported as `deferred`. Send them again in another request.

The response reports each store path as one of:

- `recorded` when its build inputs or version changed
- `unchanged` when it already listed every given build input at the same or a
  higher version
- `absent` when the cache doesn't have it
- `limit-exceeded` when it would go over a limit
- `invalid-stored` when its stored build inputs can't be read, list more than
  8,192, or lack their version, or it has a version without build inputs
- `deferred` when the request reached its budget before it

A closed cache refuses the request. Build inputs change what the cache keeps, so
only a trust rule that grants `build-inputs` allows this action. The branch and
tag presets of `cupboard oidc-trust` grant it, as do the branch rule that
`cupboard github setup` writes and the rules that `cupboard github check --fix`
writes for a flake publish job that runs on a branch push, a tag push, a
release, a manual dispatch or a schedule. The pull-request rules don't. See
[What a rule can grant](../ci/trust-rules.md#what-a-rule-can-grant).

A tenant administrator, or another caller with a grant for the
`cache:content-read` action, can read the build inputs of one store path:
`GET /build-inputs/<hash>` for the default cache, or
`GET /cache/<name>/build-inputs/<hash>` for a named cache. A public cache grants
that action to every request, so anyone can read the build inputs of its store
paths without a credential. The response reports `recorded` with the build
inputs and their version, `none` when the store path lists none, `absent` when
the cache doesn't have it, or `invalid-stored` when its stored build inputs
can't be read, list more than 8,192 or lack their version, or it has a version
without build inputs. `cupboard build-inputs show` reads them with your
`cupboard login` session, or in a GitHub Actions job with `--github-oidc`, which
requests only `cache:content-read`:

```sh
cupboard build-inputs show https://cupboard.example.workers.dev/t/acme \
  /nix/store/0123456789abcdfghijklmnpqrsvwxyz-app
```

A tenant administrator, or another caller with a grant for the `narinfo:delete`
action, can clear the build inputs of up to 128 store paths:
`POST /build-inputs/clear` for the default cache, or
`POST /cache/<name>/build-inputs/clear` for a named cache, with the store path
hashes in `storePathHashes`. The response reports each store path as `cleared`,
as `unchanged` when it listed no build inputs, or as `absent` when the cache
doesn't have it. Clear a store path that is reported as `invalid-stored` before
recording its build inputs again. A clear counts as a change for garbage
collection, so the next collection can delete the build inputs that nothing else
keeps. `cupboard build-inputs clear` clears the build inputs of the store paths
that it is given, 128 in each request, after it asks for confirmation:

```sh
cupboard build-inputs clear https://cupboard.example.workers.dev/t/acme \
  /nix/store/0123456789abcdfghijklmnpqrsvwxyz-app
```

## Retiring empty caches

A named cache can remove itself once it's empty. This is useful for short-lived
caches, such as one per pull request:

```sh
cupboard cache set-retirement https://cupboard.example.workers.dev/t/acme \
  gh-123456-pr-42 --when-empty true
```

The cache must have a default root TTL. You can't set it to retire if its roots
are permanent by default.

The cache becomes eligible to retire one default root TTL after you set this. If
you set it again, the wait starts again. Once the cache is eligible, a
maintenance pass removes it when it has no store paths, roots, grace deadlines
or work in progress. If the cache is not empty and needs a collection, it
becomes due for another check when the [collection interval][] after its last
collection ends. That can be sooner than six hours, or up to 30 days later with
a long configured interval. Any other cache that is not empty becomes due for
another check six hours later. The hourly job and maintenance queue determine
when that check runs.

## Legacy retention policies

Before each cache had its own retention settings, cupboard used tenant-wide
retention policies. Upgrading a deployment converts these automatically.
`cupboard policy` lists and removes any that are left. See the
[v0.0.34 upgrade notes](../operator/upgrade-notes.md#v0034). A new tenant never
has any.
