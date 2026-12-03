### Closing pull-request caches with GitHub webhooks

The flake preset no longer closes a pull request's cache from the workflow run
for the `closed` event. GitHub starts no such run when `GITHUB_TOKEN` closes a
pull request, or when the pull request has merge conflicts, so those caches
stayed open. A GitHub webhook now closes the cache when the pull request closes,
and each pull-request cache has an idle lifetime of 14 days that closes it when
no run has written a root to it for that long.

Upgrade in this order:

1. **The operator deploys the server.** `cupboard deploy` generates the GitHub
   webhook key `GITHUB_WEBHOOK_KEY_A`, selects it with the plain variable
   `GITHUB_WEBHOOK_KEY_CURRENT`, and prints the key once. Keep a copy, as for
   the other generated secrets. A later deploy refuses to continue when only one
   Worker has the current key, and the copy restores the key, as [Restoring a
   lost webhook key][restore-webhook-key] describes. Workflows pinned to an
   earlier release keep working: their `close-cache` job still uses the
   merged-close trust rule.
2. **Everyone who runs `cupboard` upgrades the CLI** before anyone creates a
   webhook key or an idle lifetime. Once a tenant has a webhook key, an earlier
   CLI refuses the whole `cupboard access-key list` response. Once a cache has
   an idle lifetime, an earlier CLI refuses each `cupboard cache list` page that
   contains the cache, and `cupboard cache show` for the cache.
3. **Tenant administrators move each workflow to the new release,** and drop
   `closed` from its `pull_request.types`. A `closed` run of the new preset
   publishes nothing. New pull-request caches get the idle lifetime, and any
   publishing run reopens a closed pull-request cache.
4. **Tenant administrators re-run `cupboard github setup` for each repository,**
   with the wildcard grant and a GitHub token in `GH_TOKEN` or `GITHUB_TOKEN`
   that has the repository permissions "Webhooks: write" and "Contents: read".
   Setup reads the repository's workflows to tell which releases use its
   pull-request caches, and for a private repository that read needs "Contents:
   read". Setup creates a webhook access key for the repository, installs a hook
   for `pull_request` and `meta` events, and gives the repository's open
   pull-request caches the idle lifetime. A pull-request trust rule that setup
   writes for the new release no longer allows `cache:close`, and setup keeps an
   existing rule that does. Then run `cupboard github check --fix`. The
   merged-close trust rule that earlier releases of setup wrote accepts every
   branch, so `--fix` reports it and keeps it, because a merged pull request
   into another branch may still need it. Remove that rule with
   `cupboard oidc-trust remove` once no workflow on any branch of the repository
   closes caches after a merge. To redeliver failed closures, `--fix` also needs
   the token permission "Pull requests: read", because it skips a closure whose
   pull request is open again. Jobs of `cupboard-publish.yml` with
   `manage-pr-cache: true` still close their caches from the workflow and keep
   their merged-close rule.

Run step 4 for a repository only after every workflow in it has moved to the new
release. The earlier CLI in an older workflow refuses a cache summary with an
idle lifetime, so its `cache create --if-absent` step fails for a cache that
setup gave a lifetime. Setup skips the idle lifetime, and reports the skip, when
a discovered job that uses the repository's pull-request caches pins an earlier
release, or when setup can't tell which release a job runs.

Run step 4 soon after step 3. The repository has no webhook until step 4, so a
pull request that closes between the two steps closes only through its cache's
idle lifetime.

A webhook access key appears in `cupboard access-key list` with the repository
and hook that it acts for, and with its status. Deleting it with
`cupboard access-key delete` stops its hook from closing anything;
`cupboard github check` then reports the hook as orphaned until you delete it on
GitHub or re-run setup. To replace one hook's secret, re-run setup with
`--rotate-webhook-secret`. When the repository already has the key's hook, setup
needs "Webhooks: write" before it moves the key. `cupboard github check` reports
the webhook as unverified for a caller without the wildcard grant, because the
tenant lists the webhook keys that setup creates, and the delivery log, only to
a caller with the wildcard grant.

To rotate the deployment key, for example after the deployment key has leaked,
the operator runs `cupboard deploy --rotate-github-webhook-key`, tenant
administrators re-run `cupboard github setup` for each repository, and the
operator then runs `cupboard deploy --retire-github-webhook-key`. Until the
operator retires it, the old key keeps verifying deliveries from hooks that
setup has not updated. Before retiring the old key, check the
`cupboard.github_webhook.key_slot` attribute on the control Worker's request
spans, or the key slot column of `cupboard github deliveries` in each tenant.
See [GitHub webhook keys][github-webhook-keys].

[github-webhook-keys]: ../deploying.md#github-webhook-keys
[restore-webhook-key]: ../deploying.md#restoring-a-lost-webhook-key

Before the operator rolls the server back to an earlier release, each tenant
administrator with the wildcard grant deletes the tenant's webhook access keys
with `cupboard access-key delete`. An earlier release cannot read them: it
refuses them, and shows them only to a tenant administrator with the wildcard
grant. Setup creates them again after the upgrade is redeployed.
