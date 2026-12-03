# Publishing a flake

`cupboard-flake-publish.yml` is a reusable GitHub Actions workflow. It realises
a list of your flake's outputs, can publish selected paths to a cupboard cache,
and can sign build provenance for builds observed on the runner.

This page is the guide to the workflow's options. If you haven't set the
workflow up yet, start with [the quickstart](./quickstart.md). To understand
what happens during a run, see [How a publication run works](./how-it-works.md).
[The actions reference](../reference/actions.md#cupboard-flake-publishyml) lists
every input and secret.

This page covers how to:

- [let the workflow choose the cache for each run](#using-the-preset), or
  [choose it yourself](#choosing-the-cache-and-roots-yourself);
- [publish tagged releases](#publishing-releases);
- [describe the outputs to build](#the-target-manifest), including
  [targets that are allowed to fail](#letting-a-target-fail-without-failing-the-run)
  and [targets too large for one runner](#splitting-a-large-target-into-parts);
- [reuse builds from other caches](#reusing-builds-from-other-caches);
- [choose what to build, publish and attest](#choosing-publication-behaviour);
- [find closure paths that no cache serves](#checking-the-published-closures);
- [choose the cupboard version](#selecting-the-cupboard-version);
- [check that a manifest builds without publishing](#building-without-publishing);
- [make better use of runner disk space](#making-the-most-of-the-runners);
- [turn off the diagnostic log artifact](#diagnostic-logs);
- [upgrade cupboard, add targets and add repositories](#common-tasks).

## Choosing where to publish

When publication is enabled, each run publishes to one cache. Each target also
gets a retention root, which keeps the target in the cache (see
[Retention](../admin/retention.md)). The root's name is made of two parts: a
**root prefix** shared by the whole run, such as `github:acme/app/main`,
followed by the target's own `rootSuffix` from the manifest.

You can let the workflow pick the cache, the root prefix and how long the roots
last, based on the event that triggered the run. That's what the preset does. Or
you can set them yourself.

### Using the preset

Set `preset: pull-request-and-branch` to have the workflow choose the
destination from the event. This is what [the quickstart](./quickstart.md) uses.

- A pull request from the same repository publishes to a cache for that pull
  request, `gh-<repository-id>-pr-<number>`, when publication is enabled. The
  workflow creates the cache with a 14-day idle lifetime if it doesn't exist,
  and reopens the cache before publishing if it is closed. Roots are named under
  `github:<repository>/pr-<number>/` and expire 14 days after the latest run.
  With `publish: none`, the run reads from the tenant's default cache and does
  not create a pull-request cache. Publishing PR runs also read the default
  cache and publish matching targets by reference without downloading their
  NARs. The preset does not add other PR caches as reference sources.
- A run on the branch that the `branch` input specifies (`main` by default)
  publishes to the tenant's default cache. It doesn't matter which event started
  the run. Roots are named under `github:<repository>/<branch>/` and are
  permanent. The preset adds no PR reference source on branch runs by default.
- When a pull request closes, merged or not, the GitHub webhook that
  `cupboard github setup` configures closes its cache. If the webhook isn't
  installed or GitHub fails to deliver the event, the cache's idle lifetime
  closes it once no run has written a root to it for 14 days. Closure rejects
  publication and retention-extending writes and brings root expiry forward to
  the close time. Reads and reuse remain available during the configured grace
  period. Garbage collection removes expired contents, then deletes the empty
  cache after pending work finishes. A run for a closed pull request publishes
  nothing, so it can't reopen the cache. A run that started before the pull
  request closed can, though: a `synchronize` run that was queued before the
  merge, or a re-run of an earlier run, reopens the cache after the webhook has
  closed it. No later delivery closes the cache again, so it stays open until
  its idle lifetime closes it.
- Anything else fails. That includes pull requests from forks, other branches,
  and tags.

You can't combine the preset with the `cache`, `root-prefix`, `ttl` or
`permanent` inputs.

The preset expects particular triggers and concurrency settings. See
[step 4 of the quickstart](./quickstart.md#4-add-the-workflow). Never trigger it
on `pull_request_target`, because the preset treats that as a run on the branch.

### Reusing a merged pull request's outputs

Enable this only when you trust contributors to produce branch outputs. A PR
controls its own `nix-config` and builders, even when its store paths match the
branch's derivations. Matching derivations alone do not establish that the build
environment was trusted.

Use
`underwhelmingperformance/cupboard/.github/workflows/cupboard-flake-publish-trusted.yml@vX.Y.Z`
in the caller's `uses` field, keep `preset: pull-request-and-branch`, and add
`pull-requests: read` to the caller job's permissions. The standard workflow
does not require that permission. Configure the tenant with
`cupboard github setup --trusted-contributor-reuse`.

The wrapper looks up PRs associated with the branch push commit. It selects only
one merged PR from the same repository whose merge commit matches the push SHA
and whose base branch matches `branch`. The selected cache is
`gh-<repository-id>-pr-<number>`. If lookup fails or the match is absent or
ambiguous, the branch run builds. If the selected cache lacks an output, the run
builds that output. PR runs still use only the default cache as their reference
source.

Reuse never stops a branch run. Setup requests the selected cache in the read
session only if the trust rules permit it. If they don't, or the cache doesn't
exist, the run builds the outputs that the cache would have provided, and setup
warns. The cache might not exist because the PR never published, or because its
closed cache was collected after grace. A reader without read authority can't
tell an absent cache from a private one.

A private default cache requires `cache:content-read` on the PR rule. Private PR
caches require a repository-scoped `cache:content-read` grant on the branch
rule. Without it, branch runs build instead of reusing. Setup and guided trust
repair add these grants. The nested publication jobs issue OIDC tokens for
`cupboard-flake-publish.yml`, so trust rules bind that inner workflow at the
same ref. `cupboard github check` reports the mode, permission and
read-authority requirements. Guided repair changes tenant configuration; it
reports the caller edits needed to select the wrapper and grant GitHub
permissions.

### Choosing the cache and roots yourself

Without the preset, set these inputs:

| Input         | What it does                                                         |
| ------------- | -------------------------------------------------------------------- |
| `cache`       | The named cache to publish to. Leave it empty for the default cache. |
| `root-prefix` | The start of every target's root name. Required.                     |
| `ttl`         | How long each root lasts after it was last set, such as `14d`.       |
| `permanent`   | Keep roots until they're replaced or removed.                        |
| `reuse-view`  | A reuse view to read through, on every run.                          |

For example, to publish every run to a cache called `nightly` and keep each root
for a week:

```yaml
with:
  url: https://cupboard.example.workers.dev/t/acme
  cache: nightly
  root-prefix: github:acme/app/nightly
  ttl: 7d
  trusted-public-key: cupboard-acme-1:...
```

Set either `ttl` or `permanent`, not both. If you set neither, the roots follow
the cache's own retention settings. See [Retention](../admin/retention.md).

Without the preset, the workflow doesn't create or remove caches itself, but the
first push to a named cache that doesn't exist creates it. The new cache gets
the default cache's access, priority 40 and no default root TTL. Create the
cache first with `cupboard cache create` if it needs other settings.

If you also set `reuse-view`, create the cache before the first run. The plan
job checks that the destination cache's priority is lower than the view's before
it publishes anything, and it can't read the priority of a cache that doesn't
exist yet, so the run fails.

The trust rule that accepts the run must also allow roots under your
`root-prefix`.

### Publishing releases

You might want one cache that serves every tagged release, with each release
kept under its own root. Here's how to set that up.

1. Create the cache, so you can choose its access. The first tag run would also
   create it, but with the default cache's access:

   ```sh
   cupboard cache create https://cupboard.example.workers.dev/t/acme releases \
     --access public
   ```

2. Add a trust rule that lets tag runs publish to it:

   ```sh
   cupboard oidc-trust add-github-tag https://cupboard.example.workers.dev/t/acme \
     --repo acme/app \
     --job-workflow-ref 'underwhelmingperformance/cupboard/.github/workflows/cupboard-flake-publish.yml@refs/tags/v*' \
     --cache-template releases \
     --root-template 'github:acme/app/{tag}/'
   ```

   The rule fills in `{tag}` with the tag's name. For that to work, tag names
   must be lower case and match `[a-z0-9][a-z0-9._-]*`.

3. Run the workflow when you push a tag:

   ```yaml
   on:
     push:
       tags: ['v*']

   jobs:
     publish:
       permissions:
         attestations: write
         contents: read
         id-token: write
       uses: underwhelmingperformance/cupboard/.github/workflows/cupboard-flake-publish.yml@vX.Y.Z
       with:
         url: https://cupboard.example.workers.dev/t/acme
         cache: releases
         root-prefix: github:acme/app/${{ github.ref_name }}
         permanent: true
         trusted-public-key: cupboard-acme-1:...
   ```

Your users then need only one substituter,
`https://cupboard.example.workers.dev/t/acme/cache/releases`. Because each
release has its own root, publishing a new release never stops the cache keeping
an old release's paths.

Without a preset, `cache-access-mode` requires the selected cache to have that
access on every event, including pushes, manual runs and scheduled runs. With
the `pull-request-and-branch` preset, the input selects access for publishing
pull-request caches. Branch and read-only runs use the default cache's access.

## The target manifest

The manifest lists the requested outputs. Each target specifies an output that
the workflow can build and publish. By default, the workflow reads the manifest
from the flake attribute `.#cupboardOutputs`. To use a different attribute, set
the `targets` input.

The attribute must evaluate to a list that can be converted to JSON. Each item
has these fields:

| Field         | Default   | What it means                                                                                                             |
| ------------- | --------- | ------------------------------------------------------------------------------------------------------------------------- |
| `attr`        | required  | What to build, such as `.#packages.x86_64-linux.default`.                                                                 |
| `rootDrvPath` |           | The derivation that `attr` evaluates to. See below for when it's required.                                                |
| `system`      | required  | The Nix system that the target is built for.                                                                              |
| `os`          | required  | One runner label, in printable ASCII without spaces. See [Runners](../security.md#runners) before using self-hosted ones. |
| `rootSuffix`  | required  | The end of the target's root name, after the root prefix. Must be unique in the manifest.                                 |
| `outputs`     | `["out"]` | The derivation outputs to publish, at most 149.                                                                           |
| `remote`      | `false`   | Offer the target's builds to the machines in the `builders` input.                                                        |
| `bestEffort`  | `false`   | Let the target's build fail without failing the run.                                                                      |
| `cohort`      |           | A label for building targets together. See below.                                                                         |
| `components`  |           | Publish these parts instead of the target itself. See below.                                                              |

When checking that root suffixes are unique, `app`, `/app` and `app/` count as
the same suffix.

`rootDrvPath` is required for every target except best-effort ones. A local
build-only run with `publish: none` does not need it. It lets the plan job work
from the derivation directly, without evaluating each `attr` separately. Each
cohort job evaluates `attr` again later, and fails if it gives a different
derivation.

### Building several targets in one job

Normally each target is built in its own job. To build several targets together,
give them the same `cohort` label. Targets that share a label are built in one
job, with one `nix build`. This group is called a cohort.

A cohort label can be up to 100 printable ASCII characters, without spaces.
Targets in the same cohort must have the same `system`, `os`, `remote` and
`bestEffort` values.

### Letting a target fail without failing the run

Set `bestEffort = true` on a target whose build is allowed to fail. The workflow
publishes successful outputs, updates their roots and signs eligible build
provenance even when another target fails to build. The receipt records the
failed targets. Authentication, command, publication, verification and retention
failures still fail the run.

`bestEffort` doesn't cover evaluation. The manifest is evaluated as a whole, so
if evaluating a best-effort target's `rootDrvPath` fails, the whole manifest
fails. To avoid that, wrap the evaluation in `builtins.tryEval`, and leave
`rootDrvPath` out when it fails. The target's cohort job then builds `attr`
directly, and reports the error there.

Here's a helper that does this. Use it as the value of `cupboardOutputs`, where
`self` is in scope:

```nix
let
  target = { derivation, bestEffort ? false, ... }@args:
    let
      drvPath =
        if bestEffort
        then builtins.tryEval derivation.drvPath
        else { success = true; value = derivation.drvPath; };
    in
      builtins.removeAttrs args [ "derivation" ]
      // { inherit bestEffort; }
      // (if drvPath.success then { rootDrvPath = drvPath.value; } else { });
in
[
  (target {
    attr = ".#packages.x86_64-linux.server";
    derivation = self.packages.x86_64-linux.server;
    system = "x86_64-linux";
    os = "ubuntu-latest";
    rootSuffix = "x86_64-linux/server";
  })
  (target {
    attr = ".#darwinConfigurations.laptop.system";
    derivation = self.darwinConfigurations.laptop.system;
    system = "aarch64-darwin";
    os = "macos-latest";
    bestEffort = true;
    rootSuffix = "aarch64-darwin/laptop";
  })
]
```

`builtins.tryEval` only catches `throw` and `assert`. A missing attribute or a
type error still makes the manifest fail.

If you use a remote `store`, every target needs `rootDrvPath`, including
best-effort ones.

### Splitting a large target into parts

Some targets, such as a NixOS system, have a closure too large for one runner's
disk, even though each part of it would fit. For these, you can list the parts
that you want to publish as `components`. Each component has an `attr`, a
`rootDrvPath`, and optionally `outputs`:

```nix
{
  attr = ".#nixosConfigurations.server.config.system.build.toplevel";
  system = "x86_64-linux";
  os = "ubuntu-latest";
  rootSuffix = "x86_64-linux/server";
  components = [
    {
      attr = ".#nixosConfigurations.server.config.boot.kernelPackages.kernel";
      rootDrvPath = self.nixosConfigurations.server.config.boot.kernelPackages.kernel.drvPath;
    }
    {
      attr = ".#nixosConfigurations.server.config.systemd.package";
      rootDrvPath = self.nixosConfigurations.server.config.systemd.package.drvPath;
    }
  ];
}
```

A target with components is called an aggregate target. The workflow never
evaluates or builds the aggregate itself. Instead, each component is published
as a target of its own, in its own cohort. If you give the aggregate a `cohort`
label, the components share that cohort instead. Each component takes its
`system`, `os`, `remote` and `bestEffort` values from the aggregate.

All the components share the aggregate's root. The plan refuses an aggregate
with more than 149 components. The root API separately limits each explicit
replacement of a root's target set to 149 paths; a run root can accumulate more
paths through additive updates.

The machine that activates the configuration downloads the components from the
cache. It builds or fetches the rest of the closure itself. The aggregate has no
provenance, because the workflow never builds it.

## Reusing builds from other caches

A [reuse view](./reuse-views.md) lets Nix look inside several of your tenant's
caches through one URL. If you set the `reuse-view` input, the workflow adds the
view to Nix as a second substituter, after the destination cache.

With `build: missing`, the run can use a target from the view instead of
building it. If that target is selected for publication, the workflow publishes
it to the destination
[by reference](./how-it-works.md#the-four-groups-in-the-log), without uploading
its NAR again. `build: rebuild` builds the requested output again in the
selected Nix store. Its dependencies may still come from the view or another
substituter.

Without the preset, the view is used on every run. The preset ignores
`reuse-view`: PR runs use the default cache and branch runs use no PR cache
unless you enable trusted-contributor reuse.

## Choosing publication behaviour

`build: rebuild` requires execution in the selected Nix store. For a remote
machine, set `store: ssh-ng://...`. A cohort with `remote: true` and no `store`
uses delegated builders, which can reuse outputs without executing their
builders. Planning rejects that combination with `build: rebuild` before any
cohort builds or publishes. See [Building elsewhere][building-elsewhere] for the
configuration.

[building-elsewhere]: ./building-elsewhere.md

Four inputs control how the workflow builds and publishes paths. Attestation
signing requires publication to be enabled. With `publish: none`, the workflow
builds without publishing paths or signing attestations. The defaults for
`substituter` differ between the flake workflow and the [simpler
workflow][simpler-workflow].

[simpler-workflow]: ./custom-jobs.md#the-simpler-workflow-cupboard-publishyml

| Input         | Values                                | Default here | Decision                                                                                                                                                                                                                                                                                                                                                                  |
| ------------- | ------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build`       | `missing`, `rebuild`                  | `missing`    | `missing` uses an available output and builds it otherwise. `rebuild` builds each requested output again in the selected Nix store, even if it is already available. Dependencies may still be substituted.                                                                                                                                                               |
| `substituter` | `leave`, `copy`                       | `leave`      | `copy` selects outputs available from external substituters for publication. `leave` keeps an output upstream only if external consumers can obtain matching NARs for the output and all its runtime references under the configured signature policy. Outputs built in this run remain selected. A reference source belongs to this tenant and can publish by reference. |
| `publish`     | `none`, `outputs`, `built`, `closure` | `built`      | `none` publishes no paths; `outputs` publishes selected output paths; `built` also publishes observed build intermediates and required dependency outputs available from configured tenant caches, and publishes paths from the run's store when consumers need them and no cache serves them; `closure` also publishes the runtime references of the published paths.    |
| `attest`      | `true`, `false`                       | `true`       | Sign build provenance for builds observed on the runner and attach the bundles to published paths. Reused and substituted outputs receive no new build claim.                                                                                                                                                                                                             |

`push: false` is a compatibility alias that disables publication, even when
`publish` selects outputs, built intermediates or a closure. It also disables
signing.

| Build     | Substituter | Publish                         | Attest  | Result                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------- | ----------- | ------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `missing` | `leave`     | `built`                         | `true`  | The defaults reuse available outputs, publish selected outputs, observed build intermediates and required tenant dependencies, publish paths from the run's store when consumers need them and no cache serves them, and sign build provenance for builds observed on the runner. Eligible outputs from external substituters stay upstream. Paths from a reference source can be published by reference. |
| `missing` | `copy`      | `closure`                       | `true`  | The published path set includes substituted outputs and runtime references. Only builds observed on the runner receive new build provenance.                                                                                                                                                                                                                                                              |
| `rebuild` | `leave`     | `outputs`                       | `true`  | Each requested output is built again in the selected Nix store. The workflow publishes selected outputs and signs build provenance for builds observed on the runner. Dependencies may still be substituted.                                                                                                                                                                                              |
| `rebuild` | `copy`      | `closure`                       | `true`  | Each requested output is built again and its runtime closure is published. Builds observed on the runner receive build provenance. Dependencies may still be substituted.                                                                                                                                                                                                                                 |
| Any       | Any         | `outputs`, `built` or `closure` | `false` | The workflow publishes the selected paths without signing new build provenance.                                                                                                                                                                                                                                                                                                                           |
| `missing` | Any         | `none`                          | Any     | The workflow publishes no paths or attestations. Available requested outputs can be reused.                                                                                                                                                                                                                                                                                                               |
| `rebuild` | Any         | `none`                          | Any     | The workflow builds each requested output again but publishes no paths or attestations.                                                                                                                                                                                                                                                                                                                   |

For outputs already in the destination cache or a reuse view, `publish: closure`
reads narinfos to discover their runtime references. It publishes cached
references without copying NARs into the runner or remote builder. If a
reference is absent from both caches, the workflow uses the selected Nix store
or configured substituters to obtain the missing path before publication.

With `substituter: leave`, confirmation checks anonymous access to each narinfo
and its advertised NAR. Runner-only netrc or URL credentials do not establish
access for consumers. An anonymous authentication refusal stops cohort planning
before the build with exit status 77. Temporary failures and malformed provider
responses stop planning with exit status 75. To publish selected paths from a
cache that requires runner credentials, set `substituter: copy`. Nix can still
use those credentials to obtain build inputs.

With `substituter: leave`, an output left upstream does not select its closure
for publication. If another published output references that path,
`publish: closure` still includes it. With `build: rebuild`, the substituter
choice does not affect the requested outputs because the workflow builds them
again. For an output that Nix already has or substitutes, Nix rebuilds it in
check mode and compares the result with the existing output. The run fails if
they differ. A fresh output is built once. Reusing an available output without
building it creates no new build provenance, even when this run publishes it to
the destination.

The flake workflow defaults to `publish: built`. It publishes selected requested
outputs, intermediates reported by the post-build hook, and required dependency
outputs already available from the destination, configured tenant read caches or
reuse views. This selection includes transitive build-only dependencies and
applies when the target is reused without a build.

The run also publishes paths from its own store when consumers need them and no
cache that consumers can use serves them. Consumers need the runtime closure of
each path that they fetch. A copy of a path in the destination or on an upstream
cache does not show that its references are there too. The run's walk therefore
starts from the published paths that the runner's store has, including ones that
the destination already had. When the destination kept its own, different copy
of a published path, consumers fetch that copy, so the walk reads its references
from the destination. This applies both to the publication's paths and to the
paths that the walk publishes. When the destination returns no narinfo for such
a path, the walk reads the references of the local copy and warns. With
`fail-on-divergence`, the run refuses such a copy of a path that it built, as it
does for its other publications. It also reads the references of each required
path that it publishes and of each required path that an upstream serves.
Consumers build a target of a derivation with `allowSubstitutes = false`
themselves, so they also need its build inputs, and the build inputs of each
build input that also sets `allowSubstitutes = false`. The run checks those
build inputs for every published target, including a target that the destination
already had. It doesn't check the build inputs of an intermediate, because
consumers fetch it. The rule applies however the path became valid on the
runner: the run built it, substituted it from a cache that consumers can't
reach, or found it already in the store. A local build with a build input whose
path is known only after that input is built, such as an output of a floating
content-addressed derivation, is left out, as the closure check leaves it out.
Cupboard serves no realisations, so consumers build such an input themselves.
The run checks none of the build inputs of the local build that it leaves out,
including the ones whose paths are known, and it warns about each target that
needs such a build.

A cache that consumers can use is the destination, or an upstream substituter of
the runner's Nix configuration that answers without credentials, has no
credential in its URL, and is not on a loopback or private network. Whether a
tenant cache in `read-caches` counts depends on the destination. When the
destination is public, the read cache counts if it answers without credentials.
When the destination is private, the read cache counts if the job's own
credentials can read it. The run assumes that consumers of a private destination
configure the caches in `read-caches` and have keys that can read them. Other
caches of the tenant in the runner's Nix configuration, such as the reference
source and the reuse view, don't count. The run asks the runner's Nix daemon
only about the caches that count, so it publishes a path that only a private,
netrc-authenticated or local substituter serves. When the daemon doesn't apply
the client's settings, the run counts no path as served by a cache and publishes
every path that consumers need. A path that neither a cache nor the runner's
store has causes a warning. Other substituted intermediates are excluded.

The run asks each cache for its `nix-cache-info` and retries a network error, a
408, a 429 and a 502, 503 or 504 status. A cache that answers with any other
client error, such as 404, is not a binary cache and doesn't count. When an
upstream substituter gives no answer after the retries or answers with a server
error, build-push and the plan's repair pass fail, because they would otherwise
publish or repair every path that the upstream serves. When the run has read
caches, build-push and the repair pass also fail if the destination gives no
answer. The dependency pass uses the answer only to count the dependency outputs
on upstream caches, so when an upstream cache gives no answer to the pass's
query, the pass warns and reports the outputs that the destination lacks without
that count. A read cache that refuses the job's credentials, isn't a binary
cache or gives no answer causes a warning and doesn't count.

A target that the plan retains without a build was published by an earlier run,
which may not have published its build inputs. When such a target's derivation
sets `allowSubstitutes = false`, the plan collects the build inputs that its
consumers need, in the same way. It asks the destination and the caches that
consumers can use about each one. Consumers don't read the reuse view or the
reference source, so an input that only those serve is missing too. The cohort
builds each missing build input, or substitutes it or takes it from the runner's
store when it can, and publishes it. The target stays retained. A repair build
realises the input from the output of the derivation that produces it. The plan
read that derivation from the runner's store. The plan's measurement of the
cohort's disk use includes the repair builds. The plan queries the repair
builds' unknown paths again without the narinfo cache. It then applies the
unknown-path ceiling once, to the unknown paths of the targets and of the repair
builds together. It counts each path once and drops a path that a repair build
can build or substitute.

The plan can't check every build input. It leaves out a local build with a build
input whose path is known only after that input is built, such as an output of a
floating content-addressed derivation, as the closure check does. Cupboard
serves no realisations, so consumers build such an input themselves. The plan
checks none of the build inputs of such a build, including the ones whose paths
are known, so it repairs none of them, even when the runner's store has realised
them. When the target, or a build input that refuses substitution, is such a
build, the plan keeps the target retained and warns about it.

The run root protects the published intermediates; only requested outputs enter
target roots. A remote store or an untrusted local daemon cannot report and
protect every intermediate, so select `publish: outputs` or `publish: closure`
for those stores. To build each requested output again and publish its runtime
closure, set:

```yaml
with:
  build: rebuild
  substituter: copy
  publish: closure
  attest: true
```

The rebuild applies to each requested output. Nix may still fetch its
dependencies from substituters. `publish: closure` includes those dependencies
when the output is published.

### Building without publication

`publish: none` disables publication and signing. The boolean `push` input is
also supported: `push: false` disables both. To build every requested output
again without publishing it, set:

```yaml
with:
  publish: none
  build: rebuild
```

`publish: none` by itself allows Nix to use an available output. The workflow
skips signing automatically when publication is off. A missing attestation does
not cause an available output to be rebuilt. Set `build: rebuild` when the run
must execute every requested output in the selected Nix store.

The default `attest: true` signs build provenance for builds observed on the
runner. Set `attest: false` to disable signing. A build on a delegated builder
or a selected remote store does not produce runner-local SLSA provenance.
Eligible existing bundles are inherited without changing the original statement
or signature.

### When another cohort publishes a path first

Cohorts that run at the same time can build the same derivation. If the
derivation isn't reproducible, the builds produce different contents, and the
cohort that publishes first decides what the cache serves. A later cohort keeps
the cache's copy, treats the path as published and reports the divergence. Its
job prints a warning that lists these paths, and the job summary lists each one
with both NAR hashes. Publication doesn't establish that the two copies are
interchangeable. Attestation doesn't sign these paths, because the cohort didn't
produce the contents that the cache serves.

The same applies when the cohorts upload the path at the same time. The cache
waits until it has verified the first upload. It then stores that upload, and
the later cohorts keep its copy as described above. If the first upload fails
verification, the cache stores a later upload instead, and the other cohorts
keep that upload's copy. An earlier `cupboard` release receives no NAR hash in
the verdict, so it can report a later upload as a failed upload. By then the
cache serves the copy of the upload that it stored, so running the job again
behaves as described above.

To fail the cohort instead, set `fail-on-divergence: true`. The cohort then
fails for each such path that it built in the runner's own store. A path that
the cohort didn't build, and every path of a cohort with `store` set, still
keeps the cache's copy. The input needs cupboard v0.0.50 or newer. With an
earlier release, the cohort fails before it builds. To find out which
derivations aren't reproducible, build them again with `nix build --rebuild`.

### Checking the published closures

With the preset and `publish: built` or `publish: closure`, the workflow checks
the closure of every target root after all cohort jobs have finished. Each path
in a root's closure must be in the destination cache, in a tenant cache in
`read-caches` that counts for the destination, or on one of the run's upstream
substituters, such as `https://cache.nixos.org`. The check also covers the roots
that the plan retained without a build. A read cache counts by the same rule as
for publication: when the destination is public, the read cache counts if it
answers without credentials, and when the destination is private, it counts if
the job's own credentials can read it. The check takes the read caches from
`read-caches` and reads the destination and the read caches with the job's
credentials. The check first asks each read cache for its `nix-cache-info`,
without credentials when the destination is public and with the job's
credentials when it is private. It warns about and skips a read cache that isn't
a binary cache or gives no answer, and, when the destination is private, one
that refuses. The upstream substituters are the HTTP substituters in the Nix
configuration of the job that records the closure, without their store
parameters such as `?priority=41`. Among them, the check leaves out the tenant's
own caches, any URL that contains a credential, and any host on a loopback or
private network, because a consumer elsewhere can't reach it. A path that only a
substituter with a credential or on such a host serves is a gap.

A path that no cache serves is a gap: a consumer of the root would have to build
it. A `publish: built` run publishes the paths that consumers of its targets
need when no cache that consumers can use serves them, including the missing
build inputs of the targets that it retains without a build. Build-push, the
plan and this check take the read caches from `read-caches` and count them by
the same rule. They count the same upstream substituters when the cohort jobs
and the job that records the closure have the same substituters in their Nix
configuration. In that case, a gap after such a run means that the runner's
store didn't have the path, that a cohort could not build a missing input, or
that a runtime reference of a root from an earlier run is missing. On a branch
run, which writes permanent roots, a gap fails the
`Check the published closures` job. On a pull-request run, the job reports each
gap as a warning, and the run succeeds even when the check itself fails. The job
log has a warning for each gap. The job summary lists the gaps with the first
five roots that need each one, up to 256 KiB of table, and links the closure
check report. The report is an artifact that lists every gap with every root
that needs it. GitHub keeps it for five days.

Consumers that evaluate the flake produce two kinds of path themselves, so the
check doesn't count them as gaps when no cache serves them:

- An output of a derivation with `allowSubstitutes = false`. Trivial builders in
  nixpkgs, such as `writeText` and `runCommandLocal`, set it, and so does a
  NixOS system. Nix builds such a derivation from its build inputs, even when a
  cache serves its output, when the derivation is a root's target or a build
  input of another such derivation that the consumer builds. The check models a
  consumer with Nix's default, `always-allow-substitutes = false`, and requires
  the build inputs of such a derivation in those cases and when no cache serves
  it. A consumer that sets `always-allow-substitutes` substitutes a served
  output and needs fewer of those build inputs. The check reports a missing
  build input for the roots whose consumers build the derivation. When several
  derivations produce one output path, the check merges their build inputs, so
  the report can also list roots whose consumers build a derivation without the
  missing input. When the output is only a runtime reference of a path that a
  cache serves, Nix normally substitutes it like any other path, so the check
  doesn't require its build inputs. When a build input's path is known only
  after the build, the check can't follow it, and treats the output like any
  other path.
- A path that evaluation adds to the store, such as a flake input's source or a
  file from `builtins.toFile`. No derivation builds such a path.

The check doesn't model one fallback in Nix. When a consumer substitutes a
target and a local build in the target's closure has no substitute, Nix realises
the target's input derivations and then retries the substitution. Nix builds
every local build among those input derivations from its build inputs, including
one that a cache serves. The record has no build inputs for derivations that
allow substitution, so the check sees such a local build only as a runtime
reference and doesn't require its build inputs.

If the narinfos above a gap form a reference cycle between distinct paths, which
a valid Nix store never has, the check fails with an error that gives a path in
the cycle.

A consumer that copies a root's closure by store path, without evaluating the
flake, needs these local-build outputs and evaluation sources too. Publish with
`publish: closure` to include them.

The `Record the closure of each root` job finds both kinds. It starts when the
plan job finishes, runs beside the cohort jobs, evaluates the manifest again,
and reads every derivation in the closure of the targets' derivations. For a
large manifest this takes minutes, so the plan job, which every cohort job waits
for, doesn't do it. If the job fails, a branch run fails and the check doesn't
run; a pull-request run continues.

The check skips a root when the plan doesn't know the output paths of one of its
targets: a target without `rootDrvPath`, or an output whose path is known only
after the build. It also skips a best-effort root when no cache serves one of
its targets, because the target failed and the run leaves that root as it was.
The job summary counts the skipped roots.

The check reads each path of the closures once. It asks the destination cache
for 32 paths in each request, and asks each upstream substituter only about the
paths that the caches before it don't serve. It doesn't send credentials to the
upstream substituters. When an upstream substituter answers a path's narinfo
request with HTTP 403, 404 or 410, the check counts the path as not served by
that substituter and asks the next one, as Nix does. An S3 bucket without public
listing answers 403 for a missing path. The check also counts a path as not
served when the substituter answers HTTP 401, because a consumer without
credentials can't fetch the path from it, and warns once for each such
substituter with the number of paths. Nix fails on a 401 unless `--fallback` is
set. The report lists the number of paths for each upstream substituter and each
of these statuses other than 404. Any other error from a cache fails the check.

## Selecting the cupboard version

Call the workflow at an immutable release tag, such as `@v1.2.3`. The workflow
then installs the cupboard release that was published from its own commit,
preferring the tag that you called. It checks the release's checksums and
provenance before using it.

If there's no release for that commit, the workflow builds cupboard from the
commit instead. A workflow pinned by commit SHA works the same way: it installs
the release published from that commit, or builds cupboard from the commit if
there's no such release.

To use a different release, set `cupboard-version` to an exact release tag, or
to `latest`, which includes prereleases. Only do this if you really want the CLI
to differ from the workflow.

A run with an access key needs a cupboard release that accepts access keys. With
an older release, the job fails before it runs the CLI with the key, and reports
the minimum version and the version that it found.

Once a release has been chosen, its checks are strict. If it fails them, the run
fails. The workflow never falls back to building from source.

## Building without publishing

To check that every requested output builds again, set `publish: none` and
`build: rebuild`. The run builds each requested output in the selected Nix
store, even when the output is already in the store or a substituter. Nix may
still substitute dependencies. The run publishes and signs nothing. A
local-store run does not need `rootDrvPath`.

If you only need to check that the targets can be realised, use `publish: none`
with the default `build: missing`. Nix can then use outputs that are already
available.

A build-only run makes no Cupboard publication request. With the
`pull-request-and-branch` preset, it reads from the tenant's default cache and
neither creates nor removes a pull-request cache. A public cache needs no read
grant. A private cache needs its exact `cache:content-read` grant or an access
key. A build-only run does not need publication grants.

## Making the most of the runners

These inputs help when a runner is short of disk space or needs extra
configuration:

- `maximise-space: true` deletes preinstalled software from the cohort runners
  before building, such as Xcode on macOS and language toolchains on Linux. This
  can't be undone, so only use it on ephemeral GitHub-hosted runners. With
  `build: missing`, a cohort job skips this step when the plan found the output
  of every target in the destination cache or, under `publish: built`, the
  reference source. A target that selects several outputs always counts as
  needing a build. The plan job doesn't look for missing build inputs of the
  targets, so a cohort job that skips the step can still find one to build. The
  job then warns that it didn't free disk space, and its store capacity check
  counts the build. A cohort job never skips this step with `publish: closure`
  or `publish: none`, or when the workflow builds cupboard from source or
  installs a release whose `plan cohort` does not accept `--complete-targets`. A
  cohort job that skips the step still evaluates its targets, so a flake that
  imports from a derivation can still build or download paths during that
  evaluation. On macOS, the removal runs in the background. See [how the removal
  overlaps with setup][background-removal] for what runs while it frees space.
- `enable-packing: true` packs small single-target cohorts into as few jobs as
  fit within `pack-capacity` bytes of disk. It uses measured closure sizes. If
  the measurement fails, the manifest's cohorts are used as they are.
- `gc-between-cohorts: true` runs garbage collection on the runner's store
  between the cohorts of one job's build, after each has published. A strict job
  builds its installables in at most two cohorts, one for the installables that
  build normally and one for the installables that rebuild, so it collects at
  most once. A best-effort job builds each installable as its own cohort and
  collects between them, so it benefits most. A job runs no collection after its
  last cohort, because GitHub discards the runner when the job ends, and it runs
  none with `publish: none`. This only happens on GitHub-hosted runners using
  their own store.
- `plan-runner` sets the runner label for the configure, plan and cache-removal
  jobs.
- `nix-config` specifies a flake attribute containing extra `nix.conf` text for
  the plan and cohort jobs. For example, `.#ciNixConfig` might evaluate to
  `"http-connections = 64\n"`.
- `reuse-plan-derivations: true` passes the plan job's derivations to the cohort
  jobs, so a cohort job builds the targets that the plan evaluated without
  evaluating them again. See [How a publication run
  works][reuse-plan-derivations]. It is off by default.
- `flake-input-cache: false` stops the jobs from keeping the sources of public
  flake inputs from github.com in a GitHub Actions cache. By default, the plan
  job saves them and every job restores them before it evaluates, so a job
  fetches from github.com only the inputs that are private or that the cache
  does not have yet. Inputs on other hosts are never cached. See [Reusing flake
  input sources between jobs][flake-input-cache].

[reuse-plan-derivations]: ./how-it-works.md#importing-the-plan-jobs-derivations
[flake-input-cache]: ./how-it-works.md#reusing-flake-input-sources-between-jobs
[background-removal]:
  ./how-it-works.md#how-a-macos-cohort-frees-disk-space-in-the-background

For outputs too large for a GitHub-hosted runner, see
[Building elsewhere](./building-elsewhere.md).

The complete manifest is evaluated in one Nix process so targets can share
evaluation state. The `nix-config` input applies to this evaluation as well as
the cohort builds.

When runner debug logging is enabled, manifest evaluation reports its start,
completion, target count and elapsed time to stderr. A resource monitor also
samples process memory, available memory, swap, pressure and cgroup counters
where supported. The monitor also reports disk space and the processes with the
largest resident memory use. Resource samples are collected at five-second
intervals, and monitoring stops when evaluation finishes. Normal runs do not
collect these diagnostics. Monitor failures do not fail the evaluation.

## Diagnostic logs

Each job uploads the diagnostic logs of its cupboard actions and CLI commands as
an artifact with the `cupboard-diagnostics-` prefix. The artifact expires after
five days, or sooner if the repository's artifact retention is shorter. Anyone
who can read the repository can download it. Set `diagnostics-artifact: false`
to turn the upload off. See [Logs][logs] for the contents of the logs and the
logger's redaction rules.

[logs]: ../operator/running.md#logs

## Common tasks

### Moving to a new cupboard release

If your trust rules accept `refs/tags/v*`, as the quickstart sets them up, you
don't need to change the tenant. Check that the tenant accepts the new release,
then update the `uses:` line in your workflow. The workflow file doesn't call
the new release yet, so pass its reference as `--workflow-ref`. For release
`vA.B.C`:

```sh
cupboard github check https://cupboard.example.workers.dev/t/acme \
  --repo acme/app \
  --root-prefix github:acme/app/main \
  --workflow-ref underwhelmingperformance/cupboard/.github/workflows/cupboard-flake-publish.yml@refs/tags/vA.B.C
```

[Checking one workflow reference](./github-check.md#checking-one-workflow-reference)
explains what this form of the check covers. After you update the workflow file,
run `cupboard github check` without `--workflow-ref` and `--root-prefix` to
check every publishing job.

If your tenant trusts one exact tag or commit instead, run
`cupboard github setup` with the new reference before you update the workflow.
Setup offers to remove the old rule, because the new one supersedes it. Say no
if runs using the old rule might still be in progress. You can remove it later
with `cupboard oidc-trust remove`.

### Adding a target or a platform

Add an entry to the manifest. You don't need to change the tenant, because the
trust rule already allows any root under the run's root prefix.

### Adding another repository to the same tenant

Run `cupboard github setup` for the new repository. It adds trust rules for that
repository. The normal preset adds no PR reference source on branch runs. With
trusted-contributor reuse, the selected merged PR must belong to the same
repository as the run. If you want repositories to share builds, see
[Sharing builds between repositories](./reuse-views.md#sharing-builds-between-repositories).

### Retaining closed pull-request outputs during grace

Pull-request caches close for both merged and unmerged pull requests, through
the webhook or the idle lifetime. Closure starts the cache's configured grace
period. A trusted-contributor `main` run can reuse the selected merged PR cache
during grace. Publication to the main cache retains reused paths independently
of the closed cache.

Configure the tenant's default grace period before creating pull-request caches:

```sh
cupboard cache set-default-grace https://cupboard.example.workers.dev/t/acme \
  --grace 24h
```

Existing caches keep their grace settings. Use `cupboard cache set-grace` to
change an existing cache's grace period. Closing a closed cache again doesn't
restart grace, and closure preserves existing later grace deadlines. A
publishing run for the pull request reopens the cache before it publishes. See
[Cache creation defaults] and [Closing and reopening caches].

[Cache creation defaults]: ../admin/caches.md#defaults-for-new-caches
[Closing and reopening caches]: ../admin/caches.md#closing-and-reopening-a-cache

## Closing pull-request caches

`cupboard github setup` configures a GitHub webhook for the repository. GitHub
delivers each pull request's `closed` event to the tenant, and the tenant closes
the pull request's cache, `gh-<repository id>-pr-<number>`, whether or not the
pull request was merged.

GitHub delivers the `closed` event however the pull request closes. That
includes a close or a merge by a workflow that uses `GITHUB_TOKEN`, which starts
no workflow run.

Setup:

1. Finds the repository's webhook key, or creates one. The key may close only
   the repository's pull-request caches. [Webhook keys][webhook-keys] explains
   what else it can and can't do. The key's grant template selects every
   pull-request cache of the repository. Only the wildcard grant covers such a
   template, so only a tenant administrator with the wildcard grant can create,
   list or delete the key. Setup lists and creates webhook keys, so its webhook
   steps need the wildcard grant. Setup uses only a key with this template. It
   ignores any other webhook key that acts for the repository, and
   `cupboard github check` reports such a key.
2. Creates the repository's hook, or updates the hook that has the key's URL,
   the URL of an earlier secret version, or the URL of a deleted webhook key of
   the same tenant. The hook subscribes to `pull_request` and `meta` events,
   sends JSON and verifies TLS. Setup always sends the hook's secret and never
   prints it.
3. Pings the hook and reads the ping's delivery from GitHub. A 2xx status proves
   the URL and the secret. GitHub can record the ping after a delay. If it
   hasn't after about ten seconds, setup reports the hook as unverified, and
   [`cupboard github check`][github-check-webhook] shows the result later.
4. Gives each open pull-request cache of the repository the 14-day idle lifetime
   that the preset gives new caches, so a cache closes even when its pull
   request closed before the webhook existed. Setup replaces a different
   lifetime, such as one that a tenant administrator set with
   `cupboard cache set-idle-close`, and skips a cache that closes while setup
   runs. Setup runs this step with `--skip-webhook` too.

The CLI of a release before webhook closure refuses the summary of a cache that
has an idle lifetime, so a publishing run that pins such a release fails once
its pull-request cache has one. The first release that can read idle lifetimes
is also the first whose flake workflow has no `close-cache` job, so setup uses
that job to recognise an earlier release. Setup runs step 4 only when the
`--workflow-ref` release and the release of every job that uses the repository's
pull-request caches can read idle lifetimes. Setup finds those jobs on the
repository's default branch, as [`cupboard github check`][github-check] does:
preset jobs, and installable jobs with `manage-pr-cache: true`. For an
installable job, setup reads the flake workflow of the same release.

Setup skips step 4 and reports the skip when one of these releases is earlier.
It also skips the step when it can't tell which release runs:

- for a tag pattern such as `refs/tags/v*`;
- when GitHub refuses to show the repository's workflows, because the token
  lacks the repository permission "Contents: read";
- when it can't read or model one of the repository's workflows, which
  `cupboard github check` then reports.

The existing pull-request caches then keep no idle lifetime, and if the webhook
misses a pull request's closure, its cache stays open until someone closes it.
Fix the cause that setup reports and run setup again to apply the lifetimes.
`cupboard github check --fix` decides the same way from the jobs that it
discovers.

The pull-request trust rule that setup writes doesn't permit `cache:close`,
because the preset's runs no longer close caches. When the `--workflow-ref`
release has the `close-cache` job, or the reference is a tag pattern that can
match such a release, the rule still permits it.

The GitHub requests use `GH_TOKEN`, or `GITHUB_TOKEN` when `GH_TOKEN` isn't set.
The token needs the repository permission "Webhooks: write". Without such a
token, setup still applies the tenant configuration, reports that the webhook
wasn't configured and which permission is missing, and exits 77. Pass
`--skip-webhook` to configure only the tenant. Pull-request caches then close
only through their idle lifetime. For a private repository, step 4 also needs
"Contents: read", because setup reads the repository's workflows.

Re-run setup whenever the hook needs repairing, such as after an operator
[rotates the deployment's webhook key][webhook-key-rotation]. Setup finds the
existing hook and rewrites its URL and secret. To replace a hook's secret, for
example after it has leaked, pass `--rotate-webhook-secret`. The key moves to a
new secret version, and the previous URL and secret stop working at once. When
the repository already has the key's hook, setup first writes the key's current
URL and secret to the hook. That update needs "Webhooks: write", so a token
without it stops setup before the key moves, and the hook keeps working.

`cupboard github deliveries` lists what the tenant did with each delivery,
newest first:

```sh
cupboard github deliveries https://cupboard.example.workers.dev/t/acme \
  --repo acme/app
```

```text
Received              Repository  PR  Closed      Outcome     Cache         Key slot
2026-12-01 14:03 UTC  acme/app    7   merged      closed      gh-1234-pr-7  A
2026-12-01 09:40 UTC  acme/app    5   not merged  superseded  gh-1234-pr-5  A
```

The key slot is the deployment key slot that verified the delivery. `--json`
prints the deliveries to standard output as a JSON array instead.

When you delete the repository's webhook key with `cupboard access-key delete`,
the hook's deliveries stop closing caches, but the hook stays in GitHub.
Revoking the sign-in session in which setup ran has the same effect, because it
deletes the keys that setup created in that session. The hook keeps sending
deliveries, which the tenant refuses, and `cupboard github check` reports it as
an orphaned hook. Run `cupboard github setup`, which creates a new key and
points the hook at it. Setup replaces one orphaned hook, and only when the
repository has no hook for its current key, so delete any other orphaned hook in
the repository's settings. Deleting a hook in GitHub sends a `meta` event, and
the tenant then deletes the webhook key of that hook.

[webhook-keys]: ../admin/access.md#webhook-keys
[github-check-webhook]: ./github-check.md#checking-the-webhook
[github-check]: ./github-check.md
[webhook-key-rotation]: ../operator/deploying.md#github-webhook-keys
