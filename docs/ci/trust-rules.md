# Trust rules

A CI job that publishes to your cache has to prove to cupboard that it's allowed
to. Publishing with OIDC needs no stored secret: cupboard relies on the identity
token that GitHub Actions already gives every job.

That token is signed by GitHub, and it says which repository, branch or pull
request, event and workflow the job is running for. The job sends it to
cupboard, and cupboard compares it with your tenant's **trust rules**. If a rule
accepts it, cupboard gives the job a cupboard token that lasts a few minutes and
allows only what the rule says. The job never has a long-lived cupboard secret.
A CI system without OIDC can publish with an access key instead, which is a
stored secret. See [Publishing without OIDC](./access-keys.md).

A trust rule says two things:

- which tokens to accept, for example tokens issued by GitHub Actions, for the
  repository `acme/app`, on the branch `main`;
- what a job with such a token may do, for example publish store paths to the
  default cache, and keep them under retention roots that start with
  `github:acme/app/main/`.

Each permission that a rule gives is called a **grant**.

Rule inspection and permission previews describe each allowed action and its
resource. Review every root restriction, cache pattern, template and claim
substitution before authorising a change. These restrictions appear in the
normal output because they determine what the rule permits. The issuer,
audience, claim keys and workflow references remain exact protocol values.
`--json` preserves the machine-readable rule and grant schemas.

Administrators sign in the same way. A tenant administrator is someone whose
identity matches a rule that gives full access. See
[Who can use your tenant](../admin/access.md).

You usually don't need to write rules yourself. `cupboard github setup`, in
[the quickstart](./quickstart.md), writes the rules that the flake publish
workflow needs. This page explains what those rules contain, and how to write
others.

## Why a job gets either everything that it asks for or nothing

When a job exchanges its token, it asks for the specific grants that it needs.
The exchange succeeds only if eligible matching rules collectively allow
everything that the job asked for. Separate rules can permit separate resources
or actions. The response contains exactly the requested grants.

cupboard never gives a job less than it asked for. Suppose a push asks to
publish, to set a root and to attach attestations, and the rule doesn't allow
setting roots. The whole exchange is refused. The job isn't allowed to publish
without the root. Failing at this point is safer than publishing paths that no
root keeps.

## Adding the usual GitHub rules

The `cupboard oidc-trust add-github-*` commands write rules for the common
GitHub cases. To let pull requests in `acme/app` publish to their own caches:

```sh
cupboard oidc-trust add-github-pr https://cupboard.example.workers.dev/t/acme \
  --repo acme/app
```

To let runs on the `main` branch publish to the default cache:

```sh
cupboard oidc-trust add-github-branch https://cupboard.example.workers.dev/t/acme \
  --repo acme/app --branch main
```

There is also `add-github-tag`, for release tags, and `add-github-pr-close`, for
merged PR closure by callers of `cupboard-publish.yml` with
`manage-pr-cache: true`. Each command writes one rule:

| Command               | Accepts runs with                               | Cache                                     | Roots                             | Grants                                            |
| --------------------- | ----------------------------------------------- | ----------------------------------------- | --------------------------------- | ------------------------------------------------- |
| `add-github-pr`       | `event_name=pull_request`                       | `gh-{repository_id}-pr-{pr}`              | `github:<owner>/<repo>/pr-{pr}/`  | push, root, attach, create, close, reopen, attest |
| `add-github-pr-close` | `event_name=pull_request`, `ref=refs/heads/...` | the repository's selected PR cache family | none                              | close only                                        |
| `add-github-branch`   | `ref=refs/heads/<branch>`, any event            | the default cache                         | `github:<owner>/<repo>/<branch>/` | push, root, attach, build-inputs, attest          |
| `add-github-tag`      | `ref_type=tag`, any event                       | `{tag}`                                   | `github:<owner>/<repo>/<cache>/`  | push, root, attach, build-inputs, attest          |

The grants are explained in [What a rule can grant](#what-a-rule-can-grant).
Names in braces are filled in from each run's token.

All four commands accept tokens from GitHub Actions only. They pin the
repository by its numeric IDs, and set the audience to the tenant URL. The
tenant refuses a job's token whose audience is anything else, because a job's
token is bound to the tenant only by its audience. To look up the IDs, they call
the GitHub API. For a private repository, set `GH_TOKEN` or `GITHUB_TOKEN` so
they can. They use `GH_TOKEN` if both are set.

The publication presets also accept these options:

- `--job-workflow-ref` also requires the run to use a particular workflow file.
  `--workflow-ref` is an alias, as on `github setup` and `github check`. See
  [Trusting a reusable workflow](#trusting-a-reusable-workflow).
- `--no-attest` leaves out the `attest` grant.
- `--allow-branch-workflow` accepts an exact branch workflow reference. The
  command verifies the file and explains that the rule trusts future workflow
  edits. A bare ref is resolved with GitHub's tag precedence; the rule stores
  the canonical ref.

### Pull requests

The rule works out the pull request's number from the token's `ref`, which must
be `refs/pull/<n>/merge`. It works out the cache name from the repository ID,
which GitHub signs. A token can therefore only ever reach its own pull request's
cache. If the `ref` is missing or has another form, the rule can't work out a
cache name, so the exchange is refused with status 400 and "The requested
authorization_details are not permitted". For example, a run for pull request 7
of repository 1234 can create, publish to, close and reopen the cache
`gh-1234-pr-7`. The grant does not authorise another cache or destructive cache
deletion.

Runs triggered by `pull_request_target` don't match this rule.

The flake preset needs no merged-close rule, and `github setup` doesn't add one.
A preset workflow run doesn't close the pull request's cache: the GitHub webhook
that `github setup` configures closes it, and the cache's idle lifetime closes
it if the webhook doesn't.

A merged pull request's `closed` run uses the workflow of its base branch, and
`github check` reads only the default branch. `github check --fix` therefore
offers to remove an unused merged-close rule only when the rule accepts nothing
but the default branch's ref. It reports every other unused merged-close rule
and keeps it. That includes the rule that earlier releases of `github setup`
wrote, which accepts every branch. Remove such a rule with
`cupboard oidc-trust remove` once no workflow on any branch closes caches after
a merge.

A caller of `cupboard-publish.yml` with `manage-pr-cache: true` closes its cache
in the run for the pull request's `closed` event. Merged close runs use
`refs/heads/<base-branch>` in the signed `ref`. GitHub's OIDC issuer does not
provide a signed PR number, so a merged close run cannot use the publication
rule's `{pr}` substitution. Such a caller needs a separate rule for merged
closure, and `github check` models the merged ref separately. To add the rule:

```sh
cupboard oidc-trust add-github-pr-close https://cupboard.example.workers.dev/t/acme \
  --repo acme/app --cache-template 'pr-{pr}' \
  --workflow-ref underwhelmingperformance/cupboard/.github/workflows/cupboard-publish.yml@refs/tags/vX.Y.Z
```

This rule requires a workflow pinned to a commit, tag or explicit tag pattern,
the repository and owner IDs, `event_name=pull_request`, a base-branch `ref`,
and the specified workflow. It permits only `cache:close` within the
repository's PR cache family. The provider does not sign the event's `action` or
PR number, so this authority covers the family, not a single PR. `cache:close`
does not imply metadata or content reads. Add `cache:read` explicitly to an
exact cache grant if a lifecycle caller needs metadata. Open PR tokens with
`refs/pull/<n>/merge` cannot use this rule. Publication, content reads, roots
and reopening still use the publication rule's exact PR binding. The default
preset's closure family excludes the default and release caches. A custom
template selects a different closure family.

If a caller deliberately follows a branch, pass `--allow-branch-workflow` and
use its exact `@refs/heads/<branch>` reference. This choice trusts future edits
to that branch's workflow. The helper keeps the repository and owner IDs, the
pull-request event and the PR cache family restrictions:

```sh
cupboard oidc-trust add-github-pr-close https://cupboard.example.workers.dev/t/acme \
  --repo acme/app --cache-template 'pr-{pr}' \
  --workflow-ref underwhelmingperformance/cupboard/.github/workflows/cupboard-publish.yml@refs/heads/main \
  --allow-branch-workflow
```

Deploy the server version that supports named-cache patterns before adding the
merged-close rule. See [PR cache closure][pr-cache-closure-upgrade]. GitHub
explains the ref change in [Pull request events][github-pr-events]; the [OIDC
issuer metadata][github-oidc-metadata] lists the available signed claims.

[pr-cache-closure-upgrade]:
  ../operator/upgrade-notes/release-repairs.md#pr-cache-closure
[github-pr-events]:
  https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request
[github-oidc-metadata]:
  https://token.actions.githubusercontent.com/.well-known/openid-configuration

### Branches

Any run on the branch matches, including manual and scheduled runs. The rule
always publishes to the default cache, under the branch's root.

### Tags

The cache name comes from the tag. The tag must be lower case and match
`[a-z0-9][a-z0-9._-]*`. If it doesn't, cupboard can't make a cache name from it,
and the exchange is refused.

The rule has no `create` grant, but a push doesn't need one: the first push to a
named cache that doesn't exist creates it. The new cache gets the default
cache's access, priority 40 and no default root TTL. Create the cache first with
`cupboard cache create` if it needs other settings. See
[Publishing releases](./flake-publish.md#publishing-releases).

### Choosing other cache and root names

`add-github-pr` and `add-github-tag` accept `--cache-template` and
`--root-template`. The templates can only use the command's own variables:
`{repository_id}` and `{pr}` for pull requests, or `{tag}` for tags.

In `add-github-tag`, the default root follows the cache template. So
`--cache-template releases` on its own would give every tag the same root,
`github:<owner>/<repo>/releases/`. Pass `--root-template` as well to keep each
tag's paths under its own root.

In `add-github-pr`, the root doesn't follow the cache template.

`add-github-pr-close` accepts `--cache-template` with `{repository_id}` and at
most one `{pr}`. Static templates produce an exact grant. A single `{pr}`
produces a bounded named-cache pattern with a numeric PR component; literal
characters in the template match exactly. Supply the same cache template as the
publication rule. Repeated `{pr}` remains supported for publication, but
merged-close rule generation refuses that template because independent numeric
matches would also permit mismatched PR numbers. Keep the publication rule and
configure exact `cache:close` grants in a manual lifecycle rule for those
caches.

`add-github-branch` has no templates.

All three presets accept `--read-cache` to permit content reads from the cache
that the preset selects. Add this flag when the job reads that private cache
through OIDC. The flag does not grant access to other caches or a reuse view.

## Matching a token

A rule specifies an issuer and an audience, and both must exactly match the
token's.

- The **issuer** is who signed the token. For GitHub Actions it's
  `https://token.actions.githubusercontent.com`.
- The **audience** is who the token is meant for. A cupboard job asks for the
  tenant URL, without a trailing slash. Write it the same way in the rule. The
  tenant refuses a job token whose audience is not the tenant URL.

A rule also lists **claims**: named values that the token must contain, such as
`repository_id` or `ref`. For each one, the token must have a claim of that name
whose value is a string that matches. A claim in a rule is one of two kinds:

- An exact value. The comparison is case-sensitive, and `refs/heads/main`
  doesn't match `main`.
- A regular expression, anchored at both ends.

`--claim` sets exact values. `--job-workflow-ref` can set a pattern.
`--from-file` can set a pattern on any claim.

A rule for GitHub should pin:

- The repository, by `repository_id` and `repository_owner_id`. These numeric
  IDs never change. If the repository is renamed, and someone else creates a
  repository with the old name, that new repository doesn't inherit your trust.
- The trigger: `event_name` for pull requests, `ref_type` for tags, or `ref` for
  a branch.
- Optionally, the workflow file, by `job_workflow_ref`.

### GitHub rules must pin the repository

By default, GitHub Actions signs the tokens of every repository on GitHub with
the issuer `https://token.actions.githubusercontent.com`, and each job chooses
the audience of its own token. The issuer and audience therefore don't restrict
a rule to particular repositories. A rule whose only claim is
`ref=refs/heads/main` would accept a token from the `main` branch of any
repository.

For this reason, cupboard refuses to add a rule with that issuer unless the rule
has one of these claims as an exact value:

- `repository_id`, which pins the rule to one repository;
- `repository_owner_id`, which pins the rule to every repository of one user or
  organisation. Use this only when you trust every repository of that owner,
  including repositories created later.

A pattern doesn't count as a pin. The refusal has status 400 and the code
`OIDC_TRUST_REPOSITORY_PIN_REQUIRED`. The same check applies to control trust
rules, to rules given with `--from-file`, and to the API. The `add-github-*`
commands and `cupboard github setup` always pin both IDs.

GitHub Enterprise Cloud can give an enterprise an issuer of its own, and GitHub
Enterprise Server has the issuer of its own host. Only the repositories of that
enterprise or that server receive tokens from such an issuer, so cupboard
doesn't require a pin for it.

cupboard doesn't check rules that are already stored, and still matches them.
`cupboard oidc-trust list` and `cupboard oidc-trust show` mark such a rule with
`Repository pin: None`, and `list` warns about each enabled one. Run `list` in
each tenant, and `cupboard control-oidc-trust list` for the control plane, to
find every such rule. The Worker also logs a warning, with the token's
repository, whenever an exchange through one of them succeeds; see [Trust rules
without a repository pin][unpinned-log]. An unused rule never produces that
warning, and neither does a rule whose exchanges are all refused.

A rule without a pin can accept tokens from more than one repository. For each
repository that the rule is meant to accept, add a replacement rule with the
same claims and grants that pins that repository, and check that its jobs still
exchange tokens. Remove the old rule only after that. A tenant's owner rule
can't be removed, so the only way to stop trusting an owner rule without a pin
is to replace the tenant; see [the upgrade note][owner-rule]. The API refuses to
add grants to a rule without a pin. `cupboard github check --fix` never extends
such a rule. When it repairs a job, it adds a new rule that pins both IDs, and
the unpinned rule stays enabled until you remove it.

A tenant's owner can't be a GitHub Actions identity, and neither can the
deployment's admin. Their rules can require only the `sub` claim, which contains
at most the repository's name. See [Creating a tenant][creating-a-tenant] and
[How the claim works][claim].

[unpinned-log]: ../operator/running.md#trust-rules-without-a-repository-pin
[owner-rule]: ../operator/upgrade-notes/github-repository-pins.md
[creating-a-tenant]: ../operator/tenants.md#creating-a-tenant
[claim]: ../operator/deploying.md#how-the-claim-works

## What a rule can grant

`--allow` takes one of these names. Repeat the flag for each grant:

| Grant          | Lets the job                                                          |
| -------------- | --------------------------------------------------------------------- |
| `read`         | Read private cache content.                                           |
| `push`         | Upload and publish store paths.                                       |
| `root`         | Set and list retention roots.                                         |
| `attach`       | Add published paths to a [run root](../admin/retention.md#run-roots). |
| `attest`       | Attach attestation bundles.                                           |
| `create`       | Create the cache.                                                     |
| `close`        | Close publication and expire roots with configured grace.             |
| `reopen`       | Restore publication to a closed cache.                                |
| `remove`       | Remove the cache.                                                     |
| `build-inputs` | Add build inputs to store paths that the cache already has.           |

Build inputs decide which other store paths a garbage collection keeps, so no
other grant includes `build-inputs`. The branch and tag presets grant it,
because they publish trusted builds. They grant it to every workflow that the
rule accepts, although only the flake publish workflow is meant to use it. The
pull-request preset doesn't, so a pull request can't change what a cache keeps
of the store paths that it already has. See
[Build inputs](../admin/retention.md#build-inputs). Earlier releases wrote these
presets without it. To add it to such a rule, use `cupboard oidc-trust extend`,
as [Listing, changing and removing rules](#listing-changing-and-removing-rules)
describes.

When `read` is combined with other permissions, the CLI creates a separate
content-read grant with the same cache selector. Content reads apply to the
whole cache and cannot select a root. `--root` and `--root-template` apply to
the publication grant. A read-only rule cannot use either root option.

### Access keys from a job

A job can create an [access key](../admin/access.md#access-keys) with
`cupboard access-key create`, using a subset of its own grants. Without
`access-key:create`, the key expires no later than the job's token, within 15
minutes. A rule that grants `access-key:create` for a cache lets every job that
the rule accepts create a key for that cache that lasts as long as the job
chooses, or never expires. Such a key is a long-lived secret that outlives the
job and keeps working until it expires or someone deletes it, so grant
`access-key:create` to a CI rule only when the job must hand a key to another
system. Write the grant in a rule file, as
[Writing a rule as JSON](#writing-a-rule-as-json) describes.

### Which cache a grant applies to

Every grant applies to one cache. By default, that's the default cache. To
choose another cache, use `--cache`. To make the name from the token, use
`--cache-template`. Pass one or the other. If you pass both, the template is
used.

A grant applies whether the cache is public or private. Making a cache private
doesn't change which jobs can write to it.

Trust rules can grant a CI job `cache:content-read` for one cache or
`view:content-read` for one reuse view. The job exchanges its GitHub OIDC
identity token for a short-lived Cupboard read token. An [access
key][access-key] is another option.

Read acquisition composes authority for the configured cache and view from the
preferred matching rules. Public resources require no content-read grant;
acquisition includes a permitted content-read grant and omits an unpermitted
public grant. An absent publication destination can receive scoped metadata-read
authority. That token authorises an absence response but cannot read private
content after creation. Existing private resources require their exact
content-read grants.

[access-key]: ../use/private-caches.md#access-keys

### Which roots a grant applies to

`root` and `attach` also need to know which roots they cover. Give these with
`--root` or `--root-template`. The CLI refuses a `root` or `attach` grant
without one.

A root that ends in `/` is a prefix. For example, `github:acme/app/main/` covers
`github:acme/app/main/x86_64-linux` and every other root that starts with it.
The prefix doesn't cover `github:acme/app/main` itself.

A job can list the roots that its grant covers, and what those roots point at.
Only a grant that isn't limited to particular roots can list every root in the
cache, as `cupboard root list` does.

## Trusting a reusable workflow

When a repository calls a reusable workflow, such as cupboard's flake publish
workflow, the job's token describes two things:

- The standard claims, such as `repository_id` and `ref`, still describe the
  calling repository and its run.
- `job_workflow_ref` identifies the reusable workflow's file, in the repository
  that hosts it, at the ref that the caller used. For example:
  `underwhelmingperformance/cupboard/.github/workflows/cupboard-flake-publish.yml@refs/tags/v1.4.0`.

GitHub [documents this claim][reusable-oidc] separately from the standard ones.
Pin `job_workflow_ref` together with the caller's repository and trigger, not
instead of them.

`--job-workflow-ref` accepts three forms:

| Value                                             | Matches                                                                                                   |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `owner/repo/.github/workflows/f.yml@ref`          | That file at exactly that ref. It's stored as you give it, so check it for typos.                         |
| `owner/repo/.github/workflows/f.yml@refs/tags/v*` | That file at every matching tag, including tags created later. `*` matches within one segment of the tag. |
| `owner/repo/.github/workflows/f.yml`              | That file at any ref. Only the rule's trigger pin then limits which runs match.                           |

The quickstart passes a tag pattern to `github setup`. `github setup` also
accepts a full commit ID, or a tag that has an immutable release. To trust a
branch deliberately, use an exact `refs/heads/<branch>` workflow reference with
`--allow-branch-workflow`. The trust rule accepts future edits to that workflow.

A tag pattern means you write the rule once, and every later cupboard release is
accepted without changing your tenant. There are two costs:

- Anyone who can push a matching tag to cupboard's repository is inside your
  tenant's trust boundary.
- A caller that pins the workflow by commit SHA doesn't match the rule.

To avoid both, trust one exact tag or commit instead. Then, before you move a
caller to a new release, add a rule for that release.

[reusable-oidc]:
  https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-with-reusable-workflows

## When several rules match

A token can match more than one rule. cupboard doesn't try them all. It picks
out the most preferred group of matching rules:

1. Rules that give full access (a wildcard grant) come first. This means an
   administrator's access is never reduced by a narrower rule that also matches.
2. Otherwise, rules that pin more claims come first. The issuer and audience
   don't count. A pattern counts the same as an exact value.

Within that group, cupboard composes the requested authority from the rules.
Every requested action must be permitted for its exact resource and root.
Overlapping grants do not make an explicit request ambiguous. cupboard never
falls back to a less preferred group and never returns a partial subset of the
requested grants. After signing, cupboard re-evaluates the exact authority
against current policy. Removing a rule changes the policy; an equivalent
matching rule can still permit the request.

An exchange that omits explicit grants still requires a single matching rule.
Only an interactive rule can issue implicit wildcard authority. An exchange
whose token has the tenant URL as its audience, as a CI job's token does, gets
no refresh token.

## Writing a rule by hand

`cupboard oidc-trust add` takes the tokens to accept and the grants as options.
This rule trusts the `main` branch of `acme/app`, when it runs cupboard's flake
publish workflow at any release tag. It lets those runs publish to the default
cache under `github:acme/app/main/`:

```sh
cupboard oidc-trust add https://cupboard.example.workers.dev/t/acme \
  --issuer https://token.actions.githubusercontent.com \
  --audience https://cupboard.example.workers.dev/t/acme \
  --claim repository_id=123456789 \
  --claim repository_owner_id=987654321 \
  --claim ref=refs/heads/main \
  --job-workflow-ref 'underwhelmingperformance/cupboard/.github/workflows/cupboard-flake-publish.yml@refs/tags/v*' \
  --allow push --allow root --allow attach --allow build-inputs --allow attest \
  --root github:acme/app/main/
```

To find the repository's two IDs, run:

```sh
gh api repos/acme/app --jq '.id, .owner.id'
```

### Capturing values from the token

A template makes a cache or root name from values in the token. This lets one
rule serve every pull request or every tag. `--template-source` defines the
common variables:

- `github-pr` provides `{repository_id}`, and `{pr}` from a `ref` of the form
  `refs/pull/<n>/merge`.
- `github-tag` provides `{tag}` from a `ref` of the form `refs/tags/<tag>`.

For other claims, use `--capture 'claim=^…(?<name>…)…$'`. Each named group in
the regular expression becomes a variable. The expression must be anchored at
both ends and match the whole claim.

If a template uses a capture's variables and the claim doesn't match the
expression, the token is refused. A capture that no template uses is ignored.
The name that a template produces must be a valid cache or root name.

A root template produces a prefix only when the template itself ends in `/`. If
a claim value makes the root end in `/`, for example a workflow named `release/`
in the template `ci/{workflow}`, the token is refused.

### Writing a rule as JSON

Some rules can't be written with flags, such as patterns on arbitrary claims, or
full access for another administrator. For these, write the whole rule as JSON
and pass it with `--from-file`. See
[Adding an administrator](../admin/access.md#adding-an-administrator) for an
example.

The file contains the whole rule, so the command refuses `--from-file` together
with any other rule option, including `--issuer` and `--audience`.

A named-cache binding may use `pattern` instead of `exact` or `equalsTemplate`.
The expression must be anchored at both ends, valid RE2 and at most 512
characters. It cannot be combined with template substitutions. cupboard checks
the concrete requested cache against the cache-name grammar and the pattern;
issued tokens contain the exact requested cache, not the pattern. Root, tenant
and view bindings do not accept patterns. Current authorisation checks and
refresh policy use the same matching rules.

## Listing, changing and removing rules

To see the tenant's rules, including disabled ones, one per line:

```sh
cupboard oidc-trust list https://cupboard.example.workers.dev/t/acme
```

Each line shows the rule's ID, its number of grants (or `wildcard` for full
access), its issuer, and its audience. When the rule requires one exact `sub`
claim, the line shows that subject after the issuer.

To see one rule's claims and grants:

```sh
cupboard oidc-trust show https://cupboard.example.workers.dev/t/acme <rule-id>
```

Add `--output-mode json` to either command for the complete records.

To add grants to a rule, run `cupboard oidc-trust extend` with the rule's ID and
the same grant options as `add`. This adds the `build-inputs` grant to a branch
rule, whose grants apply to the default cache:

```sh
cupboard oidc-trust extend https://cupboard.example.workers.dev/t/acme <rule-id> \
  --allow build-inputs
```

`--from-file` reads the grants to add from a JSON file that contains a list of
grants, in the form of the `permittedGrants` of a rule. The command shows the
grants that it will add and the resulting rule, then asks for confirmation.
`--yes` skips the question. The rule keeps its ID, issuer, audience, claims and
existing grants, and keeps accepting tokens throughout.

The command refuses a grant that the rule already permits for every token that
it accepts, and lists each such grant. Before it shows the plan, it also refuses
the owner rule, a disabled rule, and a GitHub Actions rule without a repository
pin, because the server refuses to extend each of them. See
[GitHub rules must pin the repository](#github-rules-must-pin-the-repository).
The server refuses the change if someone changed or disabled the rule after the
command read it. In that case, check the rule with `cupboard oidc-trust show`
and run the command again.

`cupboard github check --fix` can extend a matched GitHub rule with missing
grants. The preview lists the additional grants. The extension preserves the
rule's ID, issuer, audience, claims and existing grants, and refuses a rule that
changed after the preview. It does not disable the existing rule or create a
duplicate. Deploy a server that supports grant extensions before using this
repair.

To change a rule's identity or selectors, or remove grants, add a corrected
rule, then remove the old one:

```sh
cupboard oidc-trust remove https://cupboard.example.workers.dev/t/acme <rule-id>
```

Removing a rule disables it. It stays in the list, marked as disabled. Tokens
that it has already given out stay valid until they expire, within 15 minutes.

You can't remove the rule for the tenant's owner, which is called `owner`.

## When an exchange is refused

Most refusals only say "No trust rule matches the subject token". The same
message covers an unknown issuer or audience, a token that matches no rule, and
a token that matches more than one rule ambiguously.

If a rule matches the token but doesn't allow what the job asked for, the job is
told the request isn't permitted instead.

GitHub rules get a more helpful error in one case. If a rule pins the token's
exact `repository_id` and `repository_owner_id`, and the token's signature
checks out against that rule, the error identifies the rule. It also gives the
first of the rule's claims, in alphabetical order, that didn't match, with the
value that the rule expected and the value that the token had.

You can find these problems before a run fails.
[`cupboard github check`](./github-check.md) tests your rules against the claims
that a real run would present. For the error messages themselves, see
[Troubleshooting](../troubleshooting.md#ci-publication).

## Checking publishing jobs

`cupboard github check` reads a repository's workflow files, works out the token
and requests of each publishing job's runs, and checks them against the tenant's
trust rules and cache access. With `--fix`, it can add missing rules and extend
matched GitHub rules with missing grants.
[Checking publishing jobs](./github-check.md) describes what it checks and what
its repair changes.
