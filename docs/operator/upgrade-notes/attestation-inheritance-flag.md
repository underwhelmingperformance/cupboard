### Commits skip attestation inheritance for paths without attestations

From this version, a commit queues attestation inheritance only when the same
store path and NAR may have attestations in the same cache or in a public cache
of the tenant. Each tenant records this in a new column on its store paths. The
upgrade marks every existing store path as one that may have attestations, so
nothing that was attached before the upgrade is missed. The upgrade adds the
column without rewriting the existing rows.

#### Rolling back

You can't roll back past this release. An earlier version would attach
attestations without updating the new column, and later commits would then not
inherit them. Once a tenant has upgraded its storage, an earlier version refuses
every request for that tenant, and the tenant stays unavailable until you deploy
this release or a later one again.
