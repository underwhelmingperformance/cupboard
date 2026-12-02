### Branch runs fail on closure paths that no cache serves

With the `pull-request-and-branch` preset and `publish: built` or
`publish: closure`, the flake publish workflow now runs two more jobs on
`plan-runner`. `Record the closure of each root` evaluates the manifest again
beside the cohort jobs, and `Check the published closures` runs after every
cohort job has finished. The check covers each path in the closure of every
target root, including the roots that the plan retained without a build. Each
path must be in the destination cache or on one of the run's upstream
substituters. Until this release, a run succeeded even when a root's closure had
a path that no cache served, and consumers of the root built that path
themselves.

A branch run writes permanent roots, so a path in no cache now fails it, and so
does a failure of either job. A pull-request run reports each such path as a
warning and still succeeds. The job summary links the closure check report, an
artifact that lists each such path with the roots that need it.

The check doesn't count two kinds of path that consumers produce themselves when
no cache serves them: the outputs of derivations with
`allowSubstitutes = false`, and the paths that evaluation adds to the store. Nix
builds a derivation with `allowSubstitutes = false` from its build inputs when
no cache serves its output. It also does so when a cache serves the output, if
the derivation is a root's target or a build input of another such derivation
that the consumer builds. The check models a consumer with Nix's default,
`always-allow-substitutes = false`, and requires the build inputs in those
cases. A consumer that sets `always-allow-substitutes` needs fewer of them. A
NixOS system sets `allowSubstitutes = false`, so a branch run that publishes one
now also needs every build input of the system derivation in a cache. [Checking
the published closures][closure-check] describes the check, and [the
troubleshooting guide][troubleshooting] describes how to publish a missing path
from another cache of the tenant.

The check reads each closure path once from the destination cache, 32 paths per
request. It leaves out substituters on loopback or private networks and
substituters whose URLs contain credentials, so a branch run fails when only
such a substituter has a path. The check sends no credentials to the other
upstream substituters. When one of them answers a path's narinfo request with
HTTP 401, the check counts the path as not served by that substituter and warns
with the number of such paths. A branch run therefore also fails when the only
substituter that has a path requires credentials. Like Nix, the check also
counts a path as not served when the substituter answers 403 or 410.

[closure-check]: ../../ci/flake-publish.md#checking-the-published-closures
[troubleshooting]:
  ../../troubleshooting.md#the-closure-check-reports-paths-in-no-cache
