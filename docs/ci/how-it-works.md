# How a publication run works

This page explains what `cupboard-flake-publish.yml` does during a run. It
should help you read the run's logs and predict what a run will build.
[The quickstart](./quickstart.md) sets the workflow up, and
[Publishing a flake](./flake-publish.md) covers its options.

## The shape of a run

A run happens in two stages. First, a pair of small jobs works out what the run
has to do. Then the actual build work is spread across as many jobs as it needs,
running side by side.

1. The configure job checks the workflow's inputs and works out where the run
   publishes: which cache, which retention root names, and how long the roots
   last. It also chooses which cupboard release to install.
2. The plan job evaluates your list of targets (the `cupboardOutputs` manifest)
   and splits the targets into groups called cohorts, which are explained below.
   When you use the preset, this is also where a pull request's cache is
   created, or reopened if it is closed.
3. The cohort jobs realise the targets. There's one job per cohort, each on the
   runner that the cohort's `os` specifies. The `build`, `substituter`,
   `publish` and `attest` inputs decide what each job builds, publishes and
   signs.
4. With the preset and `publish: built` or `publish: closure`, two more jobs
   check the closures. The closure-record job runs beside the cohort jobs. It
   evaluates the manifest again and records the paths that consumers produce
   themselves. The closure-check job runs after every cohort job has finished.
   It reports the paths in each root's closure that neither the destination
   cache, a read cache that counts, nor an upstream substituter serves. See
   [Checking the published closures](./flake-publish.md#checking-the-published-closures).

Under the preset, a run for a closed pull request runs only the configure job,
so it publishes nothing and can't reopen the pull request's cache. The workflow
doesn't close the cache itself. The GitHub webhook that `cupboard github setup`
configures closes it when the pull request closes, and the cache's 14-day idle
lifetime closes it if the webhook doesn't. Closure brings root expiry forward to
the close time and starts the cache's configured grace period. Reads and reuse
remain available during grace. Garbage collection removes expired contents, then
removes the empty cache once pending work has finished. See [Closing and
reopening caches][cache-closure].

[cache-closure]: ../admin/caches.md#closing-and-reopening-a-cache

The preset uses the default cache as the reference source for PR runs. A
matching target can be published to the PR cache by reference without
downloading its NAR. Branch runs build outputs without reading PR caches by
default. [Trusted-contributor reuse][trusted-reuse] selects only the cache of
the merged PR whose merge commit matches the branch push SHA. A PR controls its
own `nix-config` and builders, so this mode requires trust in contributors.

[trusted-reuse]: ./flake-publish.md#reusing-a-merged-pull-requests-outputs

Each job has a time limit:

| Job            | Runs on            | Time limit  |
| -------------- | ------------------ | ----------- |
| configure      | `plan-runner`      | 10 minutes  |
| plan           | `plan-runner`      | 30 minutes  |
| cohort         | each cohort's `os` | 180 minutes |
| closure-record | `plan-runner`      | 30 minutes  |
| closure-check  | `plan-runner`      | 30 minutes  |

`plan-runner` is a workflow input, and defaults to `ubuntu-latest`.

If one cohort job fails, the others continue. GitHub doesn't cancel them. A run
can have at most 256 cohort jobs.

Every job that talks to cupboard signs in separately. It swaps the OIDC token
that GitHub gives the job for a short-lived cupboard token. That's why the
tenant needs a [trust rule](./trust-rules.md) that accepts the workflow.

## How targets are grouped into cohorts

A cohort is a set of targets processed together in one job. When its targets
need a build, the job passes them to `nix build` together. By default, every
target is a cohort of its own, so each target gets its own job. If you give
several targets the same `cohort` label in the manifest, they share a job
instead.

The plan job first discovers the number of targets, then evaluates at most four
at a time with `nix eval --json`. It assembles the original target objects in
manifest order and checks the complete list before planning any cohort. Private
reads use one renewing credential session for count discovery and every target.
With `publish: none`, Nix removes each target's top-level `rootDrvPath` before
JSON conversion. Planning checks the following constraints:

- Every target's `rootSuffix` must be different.
- Targets in the same cohort must have the same system, runner, and `remote` and
  `bestEffort` settings.
- No target may go over the limits on retention roots.

With `build: missing` and `publish: outputs`, the plan can omit a cohort when
its requested roots already retain the outputs that the destination cache
serves. With `publish: built`, cohort jobs still select required dependency
outputs from the configured tenant sources, even when all requested outputs are
cached. Available targets skip their builds inside the cohort. An attestation's
presence does not decide whether to build. With `build: rebuild`, each requested
output is built again on the configured builder, even if it is already
available. Nix may still substitute dependencies.

To decide whether a cohort can be omitted, the plan job checks the root of each
of the cohort's targets. A single `cupboard root targets --plan` command reads
the reconciled targets of every root, and a single `cupboard root ensure --plan`
command then ensures the roots that have targets, so the number of processes
does not grow with the number of targets. A cupboard release without
`root targets --plan`, or one that reads a different plan version, runs one
`root targets` command and one `root ensure` command per target instead. A
failed check keeps the cohorts that depended on it, and the plan still succeeds.

With `build: missing` and `publish: outputs` or `publish: built`, the plan job
asks the destination cache which target outputs it already serves. It ensures
the roots of those targets with a single `cupboard root ensure --plan` command,
which splits the roots into batches within the batch capacity of 149: each root
uses one unit per target, and at least one. A target whose root is set is
retained and needs no build; the other targets stay in their cohorts. A shared
component root is ensured only when the destination serves every component, and
then with the outputs of all the components. A cupboard release that reads a
different plan version, as `cupboard document-versions` reports, gets one
`cupboard root ensure` command per root instead.

When a reference source is configured, the plan job also probes predictable
single-output targets in that cache. With `build: missing` and
`publish: outputs`, it publishes available targets by reference, sets their
retention roots, and removes those targets from the cohort matrix. A shared
component root is published only when every component is available. A failed
probe or publication leaves the affected targets in their cohorts. The plan
receipt and summary record the publications; a cohort with no remaining targets
does not start. Each remaining cohort keeps its independent drift check and
calculates its own build set.

With `build: missing` and `publish: built`, the plan job publishes nothing from
the reference source. The cohort job publishes those targets by reference,
together with their dependency outputs. With `maximise-space: true`, the plan
job also probes the reference source for single-output targets that the
destination cache does not serve, and its summary marks each available target as
"Published by reference in the cohort". If the probe fails, the plan job prints
a warning, and the cohorts of those targets free disk space. Each cohort job
checks the reference source itself either way.

The plan also tells each cohort job whether it may build. With `build: missing`,
a cohort job builds no target when every target selects one output and the
destination cache or the reference source serves that output. With
`maximise-space: true`, such a cohort job skips freeing disk space. It frees
disk space as usual with `publish: closure` or `publish: none`, where the plan
probes neither cache, and when the workflow builds cupboard from source or
installs a release whose `plan cohort` does not accept `--complete-targets`. A
cohort job that skips the step still evaluates its targets. The cohort job also
checks availability itself. If a path disappears between the two jobs, the
cohort job warns, then builds the path without the extra disk space or refuses
the cohort when the store has too little free space. Re-running only that job
reuses the same plan, so re-run the whole workflow.

If you turn on `enable-packing`, the plan works differently. It measures the
size of each target's closure, and packs small unlabelled cohorts into as few
jobs as will fit within `pack-capacity` bytes of disk.

## What a cohort job does

Each cohort job goes through these steps:

1. It installs Nix. If the workflow's inputs ask for them, it also sets up SSH
   for remote builders, a remote store, and private flake inputs.
2. It adds the destination cache to Nix's substituters. If the run uses a reuse
   view, it adds that too, after the destination.
3. It evaluates each target's `attr` again, and fails if the result no longer
   matches the `rootDrvPath` that the plan used. This catches a flake that
   changed between jobs. With `reuse-plan-derivations: true`, it imports the
   plan job's derivations instead; see
   [Importing the plan job's derivations](#importing-the-plan-jobs-derivations).
4. On macOS with `maximise-space`, it waits for the background removal of
   preinstalled software to finish. See [how a macOS cohort frees disk space in
   the background][background-removal].
5. It sorts the targets by how they are available, and prints the groups in the
   log. `build: rebuild` puts each requested output in the build work even if
   the output was already available.
6. It builds the requested outputs that the selected build mode requires. With
   `publish: outputs`, it publishes the selected outputs. With `publish: built`,
   it also publishes intermediates built during the run with their build inputs,
   and keeps the required dependency outputs of its targets in the cache. It
   copies the dependency outputs that the destination cache doesn't have from
   the reference source, the reuse view or the tenant read caches. When the
   server lists `dependency-sources-v1`, the job copies from no other cache of
   the tenant, and doesn't copy a path whose copies in these caches describe
   different versions of it. An earlier server may choose any cache of the
   tenant that the job's token may reuse NARs from, and the job warns that it
   cannot restrict the sources. The step log shows the number of dependency
   outputs that the destination doesn't have and that the job cannot copy from
   those caches, including outputs whose copies disagree, as "Absent without a
   usable source". The cache can't serve those outputs. The job asks the Nix
   daemon whether the substituters that consumers can use serve each of them,
   reports how many are on upstream caches, and warns with the number of the
   rest, which no cache serves. When a cache gives no answer to the job's query
   of the upstream caches, the job warns and reports those outputs without the
   number on upstream caches. Outside pull requests, the job also records the
   build inputs of the paths that the destination already has, including targets
   and intermediates from earlier runs, so that a garbage collection keeps the
   dependency outputs through the targets. This needs the `build-inputs:record`
   grant in the trust rule. The run root keeps every dependency output that the
   recorded build inputs don't keep. With a cupboard release or a server from
   before build inputs, the job republishes into the run root the required
   dependency outputs that configured tenant caches or reuse views have. The job
   also publishes, from the runner's store, the runtime closure of the paths
   that it built or found in the destination, and the build inputs of its
   targets with `allowSubstitutes = false`, when no cache that consumers can use
   serves them. For a retained target whose derivation sets
   `allowSubstitutes = false`, it builds and publishes each build input that is
   in none of the caches that consumers use. The job doesn't check the build
   inputs of a local build that has a build input whose path is known only after
   that input is built, such as an output of a floating content-addressed
   derivation. Cupboard serves no realisations, so consumers build such an input
   themselves, and the job leaves those build inputs out of the repair even when
   the runner's store has them. The plan warns about each target that needs such
   a build. With `publish: closure`, it also publishes the runtime references of
   the selected outputs. With `publish: none`, it publishes nothing.
7. After publication succeeds, it sets each published target's retention root.
   The root groups' pushes of the same kind that read from the same source and
   record the same kind of receipt run as one `cupboard push`. That push sets
   the roots of its groups in batched requests, except a push that only copies
   reused paths to the destination, which sets no root. A cohort usually needs
   one push. A cupboard release that reads another version of the roots
   document, as `cupboard document-versions` reports, runs one push for each
   root group, and two for a group with both reused and attach-only paths.
8. With `attest: true`, it signs build provenance for builds observed on the
   runner plus an attribute report for successful local verification rebuilds,
   and attaches those bundles to the published paths. Signing and attachment
   happen after publication; a failure fails the job but does not remove paths
   from the cache.

### How a macOS cohort frees disk space in the background

The removal of Xcode and the simulator runtimes takes minutes on a macOS runner.
The prepare step starts the removal in the background and returns at once, so
installing Nix and setting up cupboard run while the removal frees space. The
cohort job evaluates its targets, and then waits for the removal to finish. The
wait comes before the store capacity check and before any build of the targets,
and the log shows it as "Waiting for disk space to be freed". If the removal
failed, or did not finish within 20 minutes, the cohort job fails at that point
with the output of the removal.

Two kinds of work run before the wait. A flake whose evaluation builds or
downloads large derivations (import from derivation) evaluates while the removal
is still freeing space. A cupboard that the workflow builds from source is also
built during setup, before the wait. On Linux, the cleanup runs in the
foreground before the job installs Nix.

[background-removal]: #how-a-macos-cohort-frees-disk-space-in-the-background

### The four groups in the log

In step 5, each target ends up in one of these groups. The group names are the
labels that you'll see in the job's log.

| Log label                   | Which targets                                                                                         | What happens                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Already served by the cache | The destination cache already serves their outputs.                                                   | With `build: missing`, the run can set their roots without another build or upload. |
| Reused from the tenant      | Another cache in the reuse view serves their outputs.                                                 | The run can publish them by reference (see below).                                  |
| Left to upstream caches     | An external substituter serves their outputs and `substituter: leave` excludes them from publication. | Consumers need that substituter to fetch them.                                      |
| To build                    | The selected build mode requires a build for these outputs.                                           | The run builds them and publishes the selected paths unless `publish: none`.        |

Publishing by reference means the destination cache starts serving a store path
that your tenant already stores in another cache. The bytes aren't uploaded
again. The push must be able to read the stored NAR through the destination
cache, a public cache, a cache covered by `cache:content-read`, or a reuse view
covered by `view:content-read`. Otherwise cupboard asks for the bytes, and
publishing that target by reference fails because the run has no bytes to send.
See [Shared storage][shared-storage].

A path published this way gets no new build provenance from this run, because
this run didn't build it. If the source cache is public, the destination can
inherit its eligible attestations for the path. Inheritance preserves the
original bundle and signature. See [Attestations of reused
paths][reused-attestations].

[reused-attestations]: ./attestation.md#attestations-of-reused-paths
[shared-storage]: ../security.md#shared-storage

If an earlier run published a target but its signing step failed, a later run
with `build: missing` can still reuse the target. Set `build: rebuild` to build
each requested output again and produce new build evidence. Dependencies may
still be substituted.

### When a cache has lost a NAR

A cache serves a path only when it serves both the narinfo and the NAR at the
URL that the narinfo records. If the stored NAR has gone missing, a push that
uploads the path again stores the bytes under a new URL. Upload negotiation
checks the NAR in object storage, so the first push requests an upload even if
the cache still has a narinfo for the path. Publishing by reference cannot
replace a lost NAR because the run sends no NAR bytes.

Other caches that share the same NAR, in any tenant, may still have narinfos
that record the old URL. A Nix client that reads one of those caches gets a 404
for the NAR until the cache rewrites its narinfo. After the replacement upload,
the maintenance queue finds those caches and schedules the rewrite. The queue
retries failed work. A cache's periodic verification scan can also repair its
narinfo.

### Importing the plan job's derivations

With `reuse-plan-derivations: true`, the plan job copies the derivations of
every cohort in the matrix from its store into a binary cache, together with the
sources that those derivations reference. It packs the cache into one file,
encrypts it with age and uploads the ciphertext as an artifact that expires
after one day. Each cohort job downloads the artifact by its ID, which only the
plan job can output, and copies the derivations of its targets into the runner's
store. It then deletes the downloaded file and its unpacked copy to free disk
space, and plans and builds as usual. It builds every target that has a
derivation in the plan from that derivation, so it evaluates none of those
targets. When the plan exports nothing, for example with `publish: none`, the
cohort jobs evaluate their targets as described in step 3.

The cohort job takes the derivation paths from the cohort matrix, not from the
artifact. Derivations and the sources that they reference are content-addressed:
each content address and its references produce the path's store path, so a path
can be checked without a signature. A derivation can also reference a path that
is not content-addressed, such as a build output that the flake reads during
evaluation, which import from derivation produces. Such a path needs a signature
from a trusted key, either one in `trusted-public-keys` or the public half of a
readable key in `secret-key-files`.

Both jobs apply this rule with `nix store verify`, using the keys that their own
Nix configuration trusts. The plan job checks the closure in its store before
the upload, and fails when a path has neither a matching content address nor a
trusted signature. Set `reuse-plan-derivations: false` for such a flake. Before
it copies anything, the cohort job checks the closure in the artifact, so Nix
reads the artifact as it does during the copy. A Nix daemon whose configuration
turns `require-sigs` off would not make this check for an untrusted client. Nix
then checks each copied path against its NAR hash and content address, so the
cohort job fails when the artifact lacks a path or contains a changed one.

Repository readers can download the ciphertext. The plan and cohort jobs each
authenticate to the tenant with GitHub Actions OIDC. The plan receives a public
age recipient and a ticket. To decrypt the archive, a cohort presents the ticket
and an unexpired GitHub Actions ID token. The tenant checks its current trust
rules and matches the verified issuer, repository and owner IDs, run ID, and
workflow file and revision. The grant accepts GitHub.com and GitHub Enterprise
Cloud issuers, including GHE.com issuers for enterprises with data residency. A
retried job in the same run can use the ticket for 24 hours from issue. Every
authorised job can decrypt the sources of all scheduled cohorts, including
private flake inputs.

The tenant requires the upload grants for the destination cache each time. Jobs
from two calls to the same reusable workflow in one run share this boundary when
they publish to the same cache. For direct action calls, the workflow file is
the caller's own. Any job defined in that file at the same revision and in the
same run can redeem the ticket if it has the ticket, can request an ID token and
qualifies for upload to the same destination. Use separate runs for jobs with
different trust levels. Each cohort checks the age chunks and detects truncation
before unpacking. Anyone with the public recipient can encrypt a file, so the
workflow selects the plan's upload by artifact ID and verifies the store paths
with Nix.

The tenant stores a random identity for each archive and deletes it during
expiry maintenance or a redemption after expiry. Rerun all jobs after expiry to
create a fresh archive. See [Plan archives][archive-security] for the recovery
window. An older server refuses the grant and the plan stops before upload.

[archive-security]: ../security.md#plan-archives

A cohort job that imports the derivations skips the check in step 3 that each
target still evaluates to the plan's `rootDrvPath`. `nix build` still evaluates
a target that has no derivation in the plan, such as a best-effort target that
did not evaluate. The prepare step still evaluates `nix-config`.

The plan job's "Exporting the cohort derivations" log group shows how long the
check, the copy and the packing took. The cohort job's "Importing the plan job's
derivations" log group shows how long the unpacking, the check and the copy
took. These durations are also in the diagnostic logs. The upload and the
download are separate workflow steps, so the job log shows their times too. The
artifact expires after one day. If you re-run a cohort job after that, it fails
at the download, so re-run the whole workflow instead.

## Reusing flake input sources between jobs

Nix fetches each locked flake input before it evaluates code that uses the
input, and a fresh runner has none of them. For each locked input, Nix asks its
substituters for the input's source path before it fetches the input from its
origin. With `flake-input-cache: true`, the default, the workflow keeps the
sources of public inputs in a GitHub Actions cache and uses that cache as a
substituter.

The prepare step of the plan and cohort jobs restores the cache before Nix
evaluates anything, and the evaluation of `nix-config` uses it. The cache key is
`cupboard-flake-inputs-v1-` followed by the hash of the `flake.lock` at the root
of the checkout, so a change to the lock selects a new cache. When the plan job
finds no cache for its key, it saves one after it has planned. Cohort jobs in
the same run then restore the plan job's cache.

The saved cache contains the source of an input only when all of these are true:

- The input has the type `github`, `tarball` or `file`.
- The input's origin is github.com: a `github` input without a `host`, or a
  `tarball` or `file` input whose locked URL uses HTTPS and the host
  `github.com`, `codeload.github.com` or `api.github.com`, and has no query
  string. A `github` input on GitHub Enterprise Server, which sets `host`, is
  left out. So is a URL with a query string, which can contain a token, as the
  download link of a private repository's archive does.
- The lock records the input's `narHash`, and the plan job's store has the
  source, which means that the evaluation used it.
- Every `flake.lock` entry with the same source path meets these conditions, and
  the request for each of their origins succeeds. The request proves only that a
  URL is public, not that the path contains what the URL serves. A `git` input
  and a private `github` input have the same kind of path as a public `github`
  input, so an entry with the `narHash` of a private input would otherwise prove
  that path public with an unrelated archive.
- The source has no signature, which means that the plan job fetched it from the
  origin. A source that Nix copied from a signed binary cache, such as
  cache.nixos.org, is left out, because that cache keeps serving it.
- An anonymous `GET` to github.com succeeds with a response that is not an HTML
  page. For a `github` input, the job requests
  `https://github.com/<owner>/<repo>/archive/<rev>.tar.gz`, and for a `tarball`
  or `file` input, the locked URL. The request has no credentials. An HTML page,
  such as a sign-in form, counts as a refusal.

An anonymous request to github.com sees only public repositories, and github.com
is the same public service from every network, so a success proves that the
source is public whatever networks the runner can reach. A request to any other
host proves only that this runner can fetch the source, because a self-hosted
runner, or a GitHub-hosted runner with private networking, can reach hosts that
the public cannot. The plan job therefore leaves out every input on another host
and lists those inputs once in its log. A private `github` entry is left out,
because github.com refuses the anonymous request, and `git` entries are left out
altogether.

The cache trusts every entry in the `flake.lock` of the default branch, whose
caches every branch and pull request can restore. When Nix locks a flake, it
copies the transitive entries of each input from that input's own `flake.lock`,
including their `narHash`. The authors of upstream flakes can therefore add
entries to the lock as well. Any entry can claim the `narHash` of a different
source.

The plan job caches a store path only when the job's own evaluation fetched the
path from an origin, and every `flake.lock` entry with that path is a `github`,
`tarball` or `file` entry whose github.com origin answers an anonymous request
with a success. A private source that is itself a `flake.lock` entry is never
cached. Either its origin refuses the request, or the entry is not a candidate
and the job leaves out its path for every entry.

The job does not check that a cached path contains what the public origin
serves. A source that the evaluation fetches with credentials, with
`builtins.fetchGit` or a similar function, is cached when no `flake.lock` entry
for that source exists and an entry with a public origin claims the source's NAR
hash. With an honest lock, the two sources have the same contents. With a
crafted entry, the private source goes into the cache, which pull-request runs
can restore. The crafted entry must contain the private source's NAR hash.
Pull-request runs save their caches where only runs of the same pull request can
restore them.

The plan job saves the cache only when every request got a definite answer: a
success, or a refusal with 401, 403, 404, 410 or 451. GitHub answers an
anonymous request for a private repository with 404. When a request fails, times
out or gets another status, the job does not save the cache and writes a
warning, and the next run tries again. That includes a 403 that reports a rate
limit with `x-ratelimit-remaining: 0` or `retry-after`, as well as 429 and 503.
Otherwise the cache would lack that source until `flake.lock` changes. The job
sends at most eight requests at once. A `flake.lock` entry that does not parse
leaves out only that input, with a warning.

The cache has no signing key, and the workflow does not mark it as trusted. Nix
accepts a source from it only when the narinfo's content address produces the
source's store path. It then checks the NAR against that address, and the
evaluation checks the source against the lock's `narHash`. When a cached source
fails the content-address check, Nix fetches the input from its origin.

A failure never fails a job. When the cache cannot be restored, or the copy or
the save fails, the job writes a warning and Nix fetches the inputs from their
origins. Nix reads the cache only when the job's user may add substituters,
which is true for the single-user Nix that the workflow installs.

At the end of the prepare step, the job adds the restored cache to its own
substituters unless `store` is set or Nix's effective `builders` setting lists a
machine. That setting includes the caller's `nix-config` and the runner's
`/etc/nix/nix.conf` and `/etc/nix/machines`. When the step cannot read the
setting or a machines file, it treats Nix as having remote builders. The prepare
step says in the log when it leaves the cache out. With `store` set and an empty
`nix-config`, the restore only checks whether a cache exists, because no step
reads the cache. Nix sends the job's substituter settings to the remote store's
daemon and to each `ssh-ng` builder's daemon. Those daemons cannot read a
directory on the runner, and a daemon that trusts the runner would create the
directory on the remote host. A cohort's `nix build` evaluates and builds in one
process with one set of settings, so the workflow cannot give the cache to
evaluation alone. The plan job still collects and saves the cache in those
cases, because collecting reads only its own store.

## Sharing work between cohorts: the run root

Cohorts run in parallel, and they often share dependencies. To avoid building
the same dependency twice, every cohort job adds each path that it publishes to
one shared retention root for the whole run, called the run root. Its name is
`<root-prefix>/_cupboard-run/<run-id>`.

When a cohort needs a dependency that another cohort has already published, the
cohort downloads the dependency from the cache instead of building it again. The
run root keeps those paths in the cache, so they're still there when a later
cohort needs them.

The run root lasts for `run-root-ttl`, which is 24 hours by default. You can
keep it permanently instead with `run-root-permanent: true`, and `run-root-ttl`
set to an empty string.

The run root is named after the run, not the attempt. If you rerun failed jobs,
they share the same run root as the original attempt.

## Rerunning and cancelling

- If you rerun a run, it publishes that run's commit again. Setting a root
  replaces what it points to. So if you rerun an older `main` run, `main`'s
  roots go back to pointing at that older commit's outputs.
- If you cancel a run, whatever it has already published stays in the cache,
  kept by the run root. The roots of targets that it hadn't finished stay as
  they were.
- If you rerun a publishing pull-request run after its pull request has closed,
  setup reopens the closed cache and the rerun publishes to it. If garbage
  collection has already removed the cache, the rerun creates an empty
  replacement. The pull request is already closed, so no later event closes the
  cache again. Close it yourself with `cupboard cache close` after publication.
  A cache with an idle lifetime, such as the preset's pull-request cache, also
  closes once no run has written a root to it for that long.

## Where to look when something goes wrong

The `cupboard-publication-<cohort key>` artifact contains the complete JSON
results from each cohort job, including every publication path. The
`cupboard-publish` workflow uses the artifact `cupboard-publication`. Failed
jobs upload these results too. Older CLI releases that do not write result files
skip the artifact.

- The run's summary page has a section for each job. The configure job lists the
  publication settings and the `nix.conf` lines for reading the destination
  cache. The plan job lists every target with its cohort job, runner and
  builder. It says whether the plan retained the target without building it,
  published it by reference, or left it for its cohort job to publish by
  reference. Each cohort job lists its targets with their outcome, the number of
  paths and bytes uploaded by the pushes that set their roots, and when their
  roots expire.
- Each cohort job's name gives its system, where it builds and its number of
  targets, such as `x86_64-linux on ubuntu-latest (2 targets)`. A cohort with
  one target gives the target's root suffix in place of the system and the
  count, such as `aarch64-linux/hello on ubuntu-24.04-arm`. For a remote build,
  the name gives the host of the builder or store in place of the runner.
- Each cohort job's log shows how the targets were grouped, what the job built
  and published, and why it refused to build, if it did. For example, it refuses
  when the runner has too little disk for the closure, or when too many paths
  can't be downloaded from any substituter.
- A cohort job that published nothing writes no receipt and signs nothing.
- To inspect cache read probes, re-run the failed job with debug logging
  enabled. The log reports each probe attempt with its outcome and duration, and
  each retry with its delay. For a retry after a transient HTTP status, the log
  also shows the status and any `cf-ray` header. For a retry after a network
  error, it shows the error code. An attempt whose response body failed partway
  has the outcome `body failed` and the error code. The actions also pass
  `--debug` to each `cupboard` command, if the installed release accepts it.
  Releases before v0.0.36 do not.
