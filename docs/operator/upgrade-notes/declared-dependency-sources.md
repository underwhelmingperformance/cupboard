### Dependency outputs are copied only from declared sources

With `publish: built`, the workflow copies the dependency outputs that the
destination cache doesn't have from other caches of the tenant. Until this
release, the server chose the cache to copy from among the first 16 public or
readable caches of the tenant, in the order in which they were created. A tenant
with many older pull request caches could therefore miss the newest one, such as
the merged pull request that a `main` run specifies as its reference source, and
the run left those outputs out of the cache without a message. The server could
also choose the cache of an unrelated open pull request.

Now the CLI declares the sources that a run may copy from: its reference source
and its read caches. The server considers only the caches of those sources, in
that order. When their copies of a path describe different versions of it, the
server offers no cache for that path, as a read through a reuse view refuses
such a path. The job warns about the dependency outputs that the destination
doesn't have and that the job cannot copy from those caches, and the step log
reports their number as "Absent without a usable source". Outputs whose copies
disagree count, and so do outputs that the job's token may not copy.

The CLI declares at most 16 sources, in the order above and each once. When a
run has more, the job warns that it cannot declare every dependency source and
leaves out the rest, so a cache or reuse view after the 16th cannot supply
dependency outputs. Keep the sources that a run needs within its first 16.

A reuse view can be a source, as the reference source or as a read cache. The
CLI declares the view, not its caches. The server considers the view's live
caches in the order in which they were created, and the job copies an output
from them through the view. A run that declares a private view needs
`view:content-read` for that view. A read through the view requires the same
grant. Without it, the view supplies no outputs. A job that signs in with OIDC
requests the grant for each private view among its sources, so the trust rule of
the run must permit it. An access key must already have the grant. A private
view never supplies a public destination cache.

#### Runs with an earlier CLI fail

After the server upgrade, the server refuses the dependency pass of a run whose
CLI does not declare its sources, with `DEPENDENCY_SOURCES_REQUIRED` and
HTTP 400. The run fails at that step, and the message asks for a newer CLI. The
first release that declares the sources is v0.0.56. Tenants must update the pin
of the flake publish workflow, or the `cupboard` CLI that their workflows
install, to v0.0.56 or later.

The new CLI works with an earlier server. It declares the sources only to a
server that lists `dependency-sources-v1` in the `x-cupboard-read-capabilities`
header of its cache information. Against an earlier server, the CLI warns that
the server may choose as a source any cache of the tenant that the job's token
may reuse NARs from, and the run continues as before. The job still counts the
absent dependency outputs that have no reported source.
