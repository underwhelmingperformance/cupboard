### Pull-request caches no longer copy the default cache

The `pull-request-and-branch` preset of `cupboard-flake-publish.yml`, and
`cupboard-publish.yml` with `manage-pr-cache: true`, now leave the paths that
the tenant's default cache serves out of the pull-request cache. Earlier
releases of the flake workflow copied those paths by reference, so a
pull-request cache contained every published target and the dependency outputs
that the tenant's caches had.

Anyone who installs from a pull-request cache must now configure the default
cache as a second substituter. Pass `--include-default-cache` to
`cupboard config`, or `include-default-cache: true` to the `setup` action.
Update these consumers before you move the caller to this release.

If consumers can use only the pull-request cache, set `publish: closure`. The
pull-request cache then contains the complete runtime closure of each published
output.

In `cupboard-flake-publish.yml`, pull-request runs still copy the paths of the
default cache by reference when the default cache is private and the
pull-request cache is public, because unauthenticated consumers can't read the
default cache. Flake runs that set `cupboard-version` to a release without
`cupboard plan cohort --base-cache` also copy them. A pull-request run of the
flake workflow reads a private default cache with the `cache:content-read` grant
that `cupboard github setup` adds, and needs no new grant.

In `cupboard-publish.yml`, the `build-paths` action omits the paths that the
default cache serves, whatever `cupboard-version` is selected. When the default
cache is private and the pull-request cache is public, the action publishes
those paths from the runner rather than copying them by reference. To keep those
paths in the pull-request cache, set `publish: closure`. Because
`cupboard github setup` rules match only the flake workflow, a simple workflow
using `cupboard-publish.yml` needs its own trust rule granting
`cache:content-read` on a private default cache, or `setup` leaves the base
cache unavailable.

Branch runs don't change. With `cupboard-flake-publish-trusted.yml`, a branch
run still copies the merged pull request's outputs into the default cache.

[What a pull-request cache contains][pr-contents] describes the behaviour.

[pr-contents]: ../../ci/flake-publish.md#what-a-pull-request-cache-contains
