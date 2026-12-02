# Caches

Every tenant starts with one cache, the **default cache**. Its URL is the tenant
URL:

```
https://cupboard.example.workers.dev/t/acme
```

You can add as many **named caches** as you like. Each one has its own URL:

```
https://cupboard.example.workers.dev/t/acme/cache/release
```

Nix treats each cache as a separate substituter. Each one has its own settings:
whether it's public or private, its priority, and how long it keeps store paths
(see [Retention](./retention.md)).

Most `cupboard cache` commands take the tenant URL followed by a cache name. In
the examples below, the cache is called `release`.

## Creating a cache

```sh
cupboard cache create https://cupboard.example.workers.dev/t/acme release \
  --access private
```

You must say whether the cache is public or private:

- `--access public` lets anyone read it.
- `--access private` means Nix needs an
  [access key](../use/private-caches.md#access-keys) to read it.

These options are optional:

- `--priority` sets the priority that the cache advertises to Nix. Nix tries
  caches with lower numbers first. The default is 40.
- `--root-ttl` sets the default TTL of the cache's retention roots: how long a
  root keeps its store paths after it was last set, unless the push that sets it
  chooses its own TTL. `--grace` sets a grace period. See
  [Retention](./retention.md). If you leave both out, roots never expire and the
  cache inherits the tenant's default grace period for new caches.
- `--if-absent` makes the command succeed without changing anything if the cache
  already exists. This is useful in scripts.

A cache name can be up to 63 characters long. It can contain lower-case letters,
digits, `.`, `_` and `-`, and must start with a letter or a digit.

You don't have to create a named cache before pushing to it. The first push to a
cache URL that doesn't exist yet creates the cache, with default settings: the
same access as the default cache, priority 40, permanent roots, and the tenant's
default grace period for new caches. Create the cache yourself first if you want
different settings.

## Defaults for new caches

Set the grace period for caches created from now on, including caches created
implicitly by PR publication:

```sh
cupboard cache set-default-grace https://cupboard.example.workers.dev/t/acme \
  --grace 24h
cupboard cache defaults https://cupboard.example.workers.dev/t/acme
```

The initial default is no grace. An explicit `cache create --grace` overrides
the creation default for that cache. `--grace 0s` gives the cache no additional
delay before collection. Creation defaults do not change existing caches,
including the tenant's default cache. Use [the cache's retention settings] to
change an existing cache.

To remove the creation default:

```sh
cupboard cache clear-default-grace https://cupboard.example.workers.dev/t/acme
```

These commands require tenant-domain `cache:defaults-read` or
`cache:defaults-update` authority, respectively. A grant for an individual cache
cannot change creation defaults for the tenant.

[the cache's retention settings]: ./retention.md#grace-periods

## Changing a cache's settings

To make the `release` cache public, or change its priority:

```sh
cupboard cache set-access https://cupboard.example.workers.dev/t/acme release \
  --access public
cupboard cache set-priority https://cupboard.example.workers.dev/t/acme release \
  --priority 30
```

To change the default cache instead, leave out the cache name:

```sh
cupboard cache set-access https://cupboard.example.workers.dev/t/acme \
  --access public
```

Changes take effect immediately. The cache keeps its URL and its contents.

A private cache accepts an access key or a token with a content-read grant for
it. Changing the access doesn't change any key's grants. See
[Access keys](./access.md#access-keys).

## Closing and reopening a cache

Close a named cache when publication should stop while readers can still reuse
its contents:

```sh
cupboard cache close https://cupboard.example.workers.dev/t/acme gh-1234-pr-7
```

Closing rejects new publication and retention extensions. Existing roots expire
at the original close time, and their paths receive the cache's configured grace
period. A later grace deadline already granted to a path remains in effect.
Repeating the close command does not restart grace. Garbage collection removes
expired contents, then removes the cache once pending work has finished. Closing
doesn't stop the access keys that read the cache, and doesn't remove the cache
from reuse views.

To resume publication before the cache has been removed:

```sh
cupboard cache reopen https://cupboard.example.workers.dev/t/acme gh-1234-pr-7
```

Reopening leaves previously applied expiry in effect. A new publication or root
write can renew retention explicitly. An upload admitted before close retains
the original close deadline even if it finishes after reopening.

Both commands accept `--github-oidc` and `--audience` for CI. Their grants are
`cache:close` and `cache:reopen`, separate from `cache:retire` and
`cache:delete`.

### Closing an idle cache automatically

A named cache can have an idle lifetime. The tenant object closes the cache once
no root has been written to it for that long:

```sh
cupboard cache set-idle-close https://cupboard.example.workers.dev/t/acme \
  gh-1234-pr-7 --idle-close 14d
```

`cache create` accepts the same `--idle-close` option. The lifetime counts from
the newest root write, or from the creation of the cache when it has no roots,
so a cache that has already been idle that long closes almost at once. Each root
write restarts the lifetime. The tenant object records a root write at most once
an hour, so a cache can close up to an hour before its full lifetime ends.
Reopening a cache restarts its lifetime from the time of the reopen.

The `pull-request-and-branch` preset of the [flake publish workflow][preset]
creates each pull-request cache with a 14-day idle lifetime, the same as the TTL
of its roots. The cache then closes once its roots have expired, even when no
webhook delivery closes it.

[preset]: ../ci/flake-publish.md#using-the-preset

`cache show` reports the lifetime and, while the cache is open, when it next
closes. `cache clear-idle-close` removes the lifetime. `cache set-idle-close`
and `cache clear-idle-close` need the `cache:update` grant. The default cache
can't have an idle lifetime because it can't be closed.

## Removing a cache

```sh
cupboard cache remove https://cupboard.example.workers.dev/t/acme release
```

If the cache still contains store paths, the command stops and tells you. To
remove the cache and everything in it, add `--force`. This also deletes its
retention roots and anything waiting to be uploaded. A cache that has roots but
no store paths is removed without `--force`. If there's no cache with that name,
the command succeeds and reports that it removed nothing.

Success confirms that access has been revoked and the cache has been removed.
Reads of its store paths fail, it no longer appears in `cupboard cache list`,
and its pending uploads fail. Removing a large cache takes the same work as
removing a small one. Cleanup continues asynchronously: the tenant's alarms
delete the cache's store paths, roots and pending uploads, remove staged uploads
and retire published objects in bounded batches. Shared NARs remain available to
other caches that reference them.

The server refuses the rest of any push that started before the removal, so a
push from the current `cupboard` does not create the cache again. A push starts
when it requests its push credential, before it negotiates its first paths.
`cupboard build-push` requests the credential when it publishes its first
output: during the build when it publishes outputs as they finish, and after the
build when it publishes them together. A removal before that point counts as a
removal before the push started, so the push publishes into a new, empty cache
with default settings.

A running `cupboard push` to the cache stops at its next request, or when the
server reports the removal of a path that it is waiting for, and fails with an
error that gives the cache's name. A running `cupboard build-push` whose push
has started lets its build finish, publishes nothing more, reports the removal
and exits with status 74, unless another failure has a more specific publishing
status. A push that has already sent its last request finishes without an error.
An older `cupboard` fails with an error that depends on how far the push had
progressed, and its root writes can still create the cache again.

The command asks you to confirm. In a script, add `--yes` to skip the question.

You can't remove the default cache.

If you later create a new cache with the same name, it starts empty and has
default settings. Nothing from the old cache comes back, and links to anything
that was in it stop working.

A named cache can also be set up to remove itself once it's empty. See
[Retiring empty caches](./retention.md#retiring-empty-caches).

## Seeing what's stored

| Command                               | What it shows                                                                             |
| ------------------------------------- | ----------------------------------------------------------------------------------------- |
| `cupboard cache list <url>`           | Your caches, store-path counts and read settings. Use `--details` for retention settings. |
| `cupboard cache inspect <url> [name]` | One cache in detail: access, priority, number of store paths, retention settings.         |
| `cupboard stats <url> [name]`         | How many store paths a cache has, pending uploads, and the size of what it stores.        |
| `cupboard usage <url>`                | How much storage the tenant is using, and its quota if it has one.                        |
| `cupboard root list <url> [name]`     | The cache's retention roots. See [Retention](./retention.md).                             |

The tenant keeps a running count of the store paths in each cache, and these
commands report that count. Reading it takes the same work for a large cache as
for a small one. A tenant whose data predates the running count builds it in the
background after an upgrade. Until it finishes, `cache list`, `stats` and the
commands that configure, reopen or remove a cache fail with status 503 and a
`Retry-After` header, and change nothing. `cache inspect` counts the cache's
store paths directly until then, and creating a cache works as usual.

### How storage is counted

Storage is counted once per tenant. If the same NAR or attestation bundle is
used by several store paths or caches, its storage counts once. NARs use their
compressed file size; attestation bundles use their stored byte length.

`cupboard stats` reports the unique NAR archives and attestation bundles used by
one cache. `cupboard usage` reports storage across the tenant, with its quota
and remaining space. Add `--details` to see the archive and bundle counts and
sizes in `usage`. Shared storage can appear in several cache totals, so adding
those totals does not give the tenant's usage.

If your tenant has a quota, an upload that would take it over the quota fails.
The command exits with status 1, or 74 for `build-push`, because running it
again fails in the same way. To upload again, ask the operator to raise the
quota with `cupboard tenant set-quota`, or free some space: delete store paths
that you no longer need with `cupboard delete`, or remove roots with
`cupboard root remove` so that garbage collection deletes the store paths that
they kept.

## Checking for problems

`cupboard check` makes sure that every store path in your tenant still has all
of its files:

```sh
cupboard check https://cupboard.example.workers.dev/t/acme
```

Add `--deep` to also download every file and check that its contents are
correct. This takes longer.

Any problems are shown as warnings. If there are any, the command exits with
status 1, so you can use it in CI.
