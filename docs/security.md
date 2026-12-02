# Security model

This page is for anyone deciding whether cupboard is safe enough for their
builds, or trying to work out whether a behaviour is a vulnerability. It
explains what cupboard protects, who it trusts, and where those protections
stop. [Architecture](./contributing/architecture.md) describes the mechanisms in
more depth.

## Who can do what

cupboard has a few kinds of user, and each proves who they are in a different
way:

- The **operator** runs the deployment. They sign in with an identity provider,
  Cloudflare by default, and a trust rule on the deployment's control plane
  accepts them. The first `cupboard init` from a terminal makes the person who
  runs it the operator: it presents a generated one-time claim secret with their
  identity, and deletes the secret afterwards.
- A **tenant administrator** manages one tenant. They sign in the same way, and
  a trust rule on that tenant accepts them.
- A **CI job** publishes to a tenant. It presents an OIDC token from its CI
  platform, and a trust rule on the tenant accepts it.
- A **reader of a private cache**, usually Nix, presents an access key or a
  short-lived content-read token. Nix sends both with HTTP Basic authentication.

Behind all of them is the Cloudflare account that hosts the deployment. Whoever
controls that account can do anything.

The table below sums up what each of them can do.

| Who                         | What they can do                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| The Cloudflare account      | Everything. It runs the deployment, and can read all of its data and secrets.                                       |
| The operator                | Create, suspend and remove tenants. Set quotas. Add operators. Update the deployment.                               |
| A tenant administrator      | Everything within one tenant: caches, keys, access keys, retention, trust rules.                                    |
| A CI job                    | Whatever its trust rule grants, such as publishing to one cache, setting certain roots, and attaching attestations. |
| A reader of a private cache | Whatever its access key's grants allow, such as reading one cache.                                                  |
| Anyone                      | Read public caches, and every tenant's public key.                                                                  |

Being the operator doesn't give you access to a tenant's caches or settings. The
operator can only manage a tenant's contents if they're also one of its
administrators.

`cupboard init` updates a deployment only with an operator's token. That check
doesn't protect the deployment from anyone else who has the Cloudflare account's
credentials: they can change the Workers, their secrets or D1 directly with
other tools.

## How tenants are kept apart

Each tenant's caches, narinfos, keys, trust rules, retention and sessions are
stored in a Durable Object of its own.

cupboard issues each token for one tenant, and the token identifies that tenant.
Other tenants refuse the token.

Each tenant signs its narinfos with its own key. If a client trusts one tenant's
key, that doesn't make it trust any other tenant.

All tenants share the `CUPBOARD_DB` D1 database and one R2 bucket. Inside those
resources, cupboard's code separates tenants. Tenant code is trusted with shared
store references, usage accounting and the tenant registry. Tenants cannot run
code of their own.

Control signing keys, trust rules, operator sessions, consumed subject nonces,
the administrator record and maintenance reports use a separate D1 database,
`CONTROL_DB`. Only the control Worker binds that database. Tenant Workers and
tenant Durable Objects cannot read or change control authority through D1.

### Shared storage

cupboard stores each NAR once, under its hash, however many tenants publish it.
Each tenant is charged for it separately.

This sharing doesn't tell one tenant what another has stored. When a push asks
which NARs it needs to upload, cupboard asks for every NAR that the pushing
tenant doesn't already refer to, even if another tenant has stored it. A cache
only serves NARs that its own store paths refer to.

One weak signal remains. After an upload, a NAR that another tenant had already
stored may become available sooner than a new one.

Within a tenant, a push reuses a NAR that the tenant already stores only if the
push can already read it. The push can read a NAR that one of these caches
refers to:

- the destination cache;
- a public cache in the tenant;
- a cache that its token has `cache:content-read` for;
- a cache in a reuse view that its token has `view:content-read` for.

Otherwise the push uploads the bytes. cupboard asks for them in the same way as
for a NAR that the tenant doesn't store, so the answer doesn't reveal that a
private cache has the NAR. If a NAR has references only in private caches that
the token cannot read, the job must upload the bytes before publishing to a
public cache.

A tenant administrator can run `cupboard check --shared-access <tenant-url>` to
list NAR hashes with readable references in both public and private caches. The
report changes no references. Review the shared NARs before removing any
publications; legitimate publications can share the same NAR.

## How cupboard checks what it serves

cupboard verifies every upload before publishing it. A client uploads to a
staging area, and can't write anywhere else. The server decompresses each upload
and checks its NAR hash and size against what the client declared. Only then
does it publish the NAR. It copies the verified bytes into place with a second
hash check.

Every narinfo is signed with the tenant's key. A client should only trust a key
that comes from a trusted source. If a client fetches the key from the
deployment's `/pubkey` endpoint, the client has to trust the deployment on that
first fetch.

Attestations record where published store paths came from. See
[Attestations](./ci/attestation.md).

## Where keys and secrets are kept

| What                                     | Where it's kept                                        | How it's protected                                                                                                                                                |
| ---------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tenant signing and access-token keys     | The tenant's Durable Object storage                    | Cloudflare's storage encryption. cupboard adds none.                                                                                                              |
| Control keys, which sign operator tokens | `CONTROL_DB`                                           | Encrypted with `CONTROL_KEY_WRAP_SECRET`.                                                                                                                         |
| `CONTROL_KEY_WRAP_SECRET`                | Only the control Worker, and the operator's copy       | The tenant Worker never has it. HKDF also uses this secret to derive the keys that encrypt operator refresh tokens.                                               |
| R2 access key                            | The tenant Worker                                      | It gives access to every tenant's stored objects.                                                                                                                 |
| `PUSH_ID_SIGNING_KEY`                    | Both Workers                                           | It signs push IDs. HKDF also uses this secret to derive the keys that encrypt tenant refresh tokens and identities in tenant access tokens.                       |
| `GITHUB_WEBHOOK_KEY_A` and `_B`          | Both Workers                                           | Each GitHub webhook's secret is derived from the key in one of the slots. A leaked key lets its holder sign deliveries for every hook whose secret comes from it. |
| Access keys                              | The tenant's Durable Object storage, as SHA-256 hashes | Each key contains 32 random bytes. The plaintext is never stored.                                                                                                 |
| CLI sessions and Cloudflare sign-in      | `~/.config/cupboard` on each machine                   | File permissions. The Cloudflare sign-in can deploy to the account.                                                                                               |

Changing `PUSH_ID_SIGNING_KEY` ends every tenant refresh session issued by this
release, and tenant administrators with such a session have to sign in again.
Changing `CONTROL_KEY_WRAP_SECRET` ends every operator session in the same way.
Tenant access tokens issued before a change of `PUSH_ID_SIGNING_KEY` can no
longer create access keys, and they expire within 15 minutes.

Each GitHub webhook belongs to a webhook access key. The hook's secret is
derived from a deployment key, the tenant, the access key's ID and its secret
version. The control Worker verifies a delivery's signature before it parses the
body. The tenant object then checks the access key, and checks that an enabled
trust rule that matches the creator's identity still covers the grant, before a
delivery can close a cache. A webhook can close at most the pull-request caches
of its own repository.

To revoke one hook, delete its access key with `cupboard access-key delete`, or
delete the hook on GitHub, which also deletes the key when GitHub reports the
deletion. If one hook's secret leaks, re-run `cupboard github setup` with
`--rotate-webhook-secret`, which moves the access key to a new secret version.

If the deployment key leaks, anyone with it can sign deliveries for any tenant,
access key and secret version while its slot is set. Those deliveries can close
pull-request caches, and a forged `meta` `deleted` delivery deletes a webhook
key. Rotate the key in stages, so that the hooks keep working while tenant
administrators re-run setup, and retire the old key as soon as the hooks have
moved. See [GitHub webhook keys][github-webhook-keys].

[github-webhook-keys]: ./operator/deploying.md#github-webhook-keys

When a client uploads to R2, it gets a temporary credential. That credential can
only write to its own push's staging area, and lasts at most six hours.

Publishing with OIDC needs no stored secret, and neither does reading a private
cache when the job's trust rule grants the content read. A CI system without
OIDC can publish or read with an access key, which is a stored secret. A trust
rule that grants `access-key:create` lets the jobs that it accepts create
long-lived keys. See
[Access keys from a job](./ci/trust-rules.md#access-keys-from-a-job).

### Plan archives

With `reuse-plan-derivations`, GitHub retains the encrypted workflow artifact
for one day. The tenant creates a random age identity for each archive and
stores it in its Durable Object. A job with the ticket must authenticate through
GitHub Actions OIDC and qualify for upload negotiation, status and commit on the
destination cache. The tenant matches the GitHub issuer, repository, owner, run,
workflow file and workflow revision from issuance. Two calls to that workflow in
the same run and cache can therefore share access. Use separate runs for
publications with different trust levels.

The ticket expires after 24 hours. Redemption checks expiry before releasing the
identity and deletes an expired row. Tenant maintenance also deletes due rows.
Rolling the server back to a build without archive support pauses deletion until
an archive-capable build resumes maintenance. Once the live row is gone,
deployment secrets cannot reconstruct its key. A cohort job that received the
identity may have retained a copy. Cloudflare provides [point-in-time
recovery][archive-pitr] for the preceding 30 days. A Cloudflare account
controller or compromised code running in the tenant Durable Object can restore
a database state that still contains the identity.

[archive-pitr]:
  https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api

## Sign-in sessions

When an operator signs in, the control plane issues a refresh token with the
10-minute access token. The CLI uses the refresh token to renew the access token
for up to 30 days after the sign-in. Each renewal checks the control-plane trust
rules again, and ends the session when they no longer accept the identity or its
authority. A token whose audience is the deployment URL, such as the token of a
GitHub Actions job, gets only an access token, because the job can request a new
token from GitHub whenever it needs one.

A tenant issues the same kind of session to everyone who signs in, whatever
grants the matching trust rules permit. A token whose audience is the tenant
URL, as for a CI job, gets only an access token. A tenant also issues no refresh
token for a request for content-read grants only, such as a read acquisition.

A tenant access token contains its grants, the trust rule that issued them when
one rule covers them (`cb_rule`), and the id of the refresh session that it came
from (`cb_session`). It also contains the verified identity that it was issued
for, in `cb_identity`, encrypted so that anyone with the token can't read it. A
token narrowed by attenuation keeps all three. Revoking a session with
`cupboard session revoke` also deletes every access key below it.

The server rotates a session's refresh token on each renewal. When a refresh
token that was already used arrives again after the retry grace, the server ends
the session. A lost refresh response or a restored backup causes such a replay
as well as a stolen token, so the server doesn't delete the keys below the
session: deleting long-lived keys needs a deliberate revocation. A key created
with `access-key:create` outlives the session, and any other key expires no
later than the token that created it. The CLI that presents the replayed token
reports the replay, and `cupboard session list` shows the ended session with the
time of the replay and the number of keys below it. To deal with a theft, find
the session with `cupboard session list`, run `cupboard session revoke` with its
ID, which deletes the keys below it, and check the remaining keys with
`cupboard access-key list`.

A subject token can be bound to the server that exchanges it in two ways. It is
audience-bound when its audience is the tenant or deployment URL, as for a
GitHub Actions job. It is nonce-bound when the token request includes a random
seed and a list of target URLs, the list includes the server's URL, and the
token's `nonce` claim matches the list and the seed. The `nonce` claim is the
unpadded base64url encoding of SHA-256 over the JSON array
`["cupboard/subject-binding/v1", targets, seed]`. The server accepts a
nonce-bound token only within five minutes of the token's issue time. It keeps
each consumed nonce for 30 days and refuses another token with the same nonce
while that record remains. A refreshed ID token from Cloudflare repeats the
nonce of the original sign-in with a new issue time, so the age limit alone
would not refuse it. The server refuses every other external subject token with
the problem `subject-token-unbound`. That includes a token that has a `nonce`
claim but arrives without the seed and the targets.

The CLI binds browser sign-ins whose ID tokens it exchanges with a cupboard
server. It chooses a new seed for each sign-in and checks that the returned ID
token contains the requested nonce before it sends the token anywhere. The
targets are the URLs that the command contacts: the URL that you gave it, a
tenant URL built from that URL and a slug that you chose, or, for
`cupboard init`, the deployment URL from the plan. The CLI never takes a target
from a server's response or a redirect. It keeps a sign-in in memory only, for
the rest of the command, and presents its token at most once to each target. It
never presents a refreshed ID token or a token from disk: `cupboard login`
requests no Cloudflare refresh token and saves no Cloudflare sign-in, and the
Cloudflare sign-in that `cupboard init` saves is used only for the Cloudflare
API. A `--headless` sign-in uses the same authorisation code flow and receives
the redirect through the loopback listener or a pasted URL. Its token is bound
in either case.

## Requests from other sites

A browser can keep an access key that someone typed into its HTTP Basic prompt,
and sends it with later requests to the deployment, including requests that
another site starts. The admin API and the commit WebSocket therefore refuse a
request that a browser sent from another site. A browser marks such a request
with `Sec-Fetch-Site`, or with an `Origin` that differs from the deployment's
when it sends no `Sec-Fetch-Site`. The CLI and the Actions send neither header.
The admin API also accepts only a JSON request body, so an HTML form on another
site cannot submit to it.

Cache reads accept requests from other sites. A browser does not let the other
site read the response, but the other site can see whether a request succeeded,
for example from the load and error events of an image or script that it points
at a narinfo. The browser sends the credentials that it keeps with that request,
so a page on another site can learn whether a store path exists in a private
cache when the user's browser has credentials for that cache.

## Revoking access

| To revoke                     | Do this                                                                                                                | It takes effect                                                                                                                                    |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| An administrator              | Remove every matching trust rule that permits their authority.                                                         | Within 10 minutes, when their access token expires.                                                                                                |
| A CI job                      | Remove its trust rule.                                                                                                 | Within 15 minutes.                                                                                                                                 |
| A sign-in session             | List it with `cupboard session list`, then run `cupboard session revoke`. This also deletes every access key below it. | Within 10 minutes; renewal stops at once.                                                                                                          |
| An operator's sign-in session | List it with `cupboard deployment session list`, then run `cupboard deployment session revoke`.                        | Within 10 minutes; renewal stops at once.                                                                                                          |
| A leaked access token         | [Rotate the access-token key](./admin/keys.md#access-token-keys), then retire the old one.                             | Immediately.                                                                                                                                       |
| A leaked access key           | Delete it with `cupboard access-key delete`.                                                                           | At once for new admin, upload and commit requests, and within five minutes for reads. Work that the key started can continue for up to 15 minutes. |
| A compromised signing key     | [Rotate it](./admin/keys.md#rotating-the-signing-key), and remove it from clients.                                     | As clients are updated.                                                                                                                            |

`cupboard logout` deletes the sessions saved on one machine, and with
`--cloudflare` the saved Cloudflare sign-in too. It also sends the server, or
Cloudflare, a revocation request for the refresh token of each one. A copy of a
revoked session taken from that machine then cannot be renewed. A copy of a
cupboard access token remains valid for up to ten minutes, and a copy of a
Cloudflare access token until it expires. If a revocation fails, logout still
deletes the local copy and reports the failure. A copy of that session keeps
working until it expires or one of the steps above revokes it.

## Who else you're trusting

Some of cupboard's security depends on people and systems outside cupboard
itself.

By default, operators and tenant administrators sign in with their Cloudflare
accounts, through an OAuth client that every cupboard deployment shares. A token
works only at the servers that it is bound to: the nonce of a sign-in token
commits to the URLs that the CLI signs in to, and the audience of a CI token is
the tenant or deployment URL. A deployment that receives your token therefore
can't use it at another deployment, and no server accepts a sign-in token twice.
See [Sign-in sessions](#sign-in-sessions).

You still trust the accounts that sign in. Anyone who controls your Cloudflare
account, or your account at another identity provider that a trust rule accepts,
can sign in as you and then has all of your rights in cupboard. Anyone who
controls the identity provider itself can do the same for every account that it
issues. Anyone who controls the Cloudflare account that hosts the deployment
controls everything.

If you write a trust rule that accepts cupboard's reusable workflow at
`refs/tags/v*`, you're also trusting the people who publish cupboard's release
tags. That rule accepts every future release, so anyone who can push such a tag
to cupboard's repository is inside your tenant's trust boundary. See
[Trusting a reusable workflow](./ci/trust-rules.md#trusting-a-reusable-workflow).

By default, GitHub Actions signs the tokens of every repository with one issuer,
and each job chooses the audience of its token. A trust rule for that issuer is
therefore limited to your repositories only by its claims. cupboard refuses a
new rule for that issuer, on a tenant or on the control plane, unless it
requires an exact `repository_id`, or an exact `repository_owner_id` for every
repository of one owner. It also refuses that issuer as a tenant's owner and as
the deployment's admin in a claim. cupboard still matches stored rules without a
pin. `cupboard oidc-trust list` and `cupboard control-oidc-trust list` warn
about each enabled one. Each Worker also writes a warning to its log when a
token exchange or a read acquisition through one of them succeeds. A refused
exchange writes no warning, so the log can't show that no token matched. See
[GitHub rules must pin the repository](./ci/trust-rules.md#github-rules-must-pin-the-repository).

When a cache publishes a store path, it inherits the existing attestations of a
public cache in the same tenant that serves the path with the same NAR, and of
its own earlier generation of the path. Publishing by reference from a public
cache therefore brings that cache's attestations with it. Attestations in
another private cache stay in that cache. See
[Attestations of reused paths](./ci/attestation.md#attestations-of-reused-paths).

The pull-request preset gives each pull request its own cache and refuses pull
requests from forks. PR runs reuse the default cache; branch runs build outputs
without PR-cache reuse by default. A PR controls its own `nix-config` and
builders, so matching a branch derivation does not establish a trusted build
environment. The trusted-contributor workflow explicitly allows a branch run to
reuse only its merged PR's cache. Enable it only when you trust those
contributors.

If a reuse view includes PR caches, every included PR can offer paths to the
view's readers. When caches disagree about a path, the view treats the path as
missing. Agreement does not establish that the bytes came from a trusted build.

## Runners

A trust rule controls which repository, trigger and workflow can publish. It
doesn't control which machine runs the job. Any runner that picks up an accepted
job can publish. Attestations record which runner ran the job, but only after
the fact. They don't prevent anything.

Runner labels can't close that gap. A label is just routing information, set by
whoever runs the runner. It isn't a verified identity:

- GitHub sends a job to any runner that has the labels that the job asks for.
- A self-hosted runner can have any label.
- A pull request can change which labels its own jobs ask for.

If your repositories only use GitHub-hosted runners, you don't need to do
anything more. If you use self-hosted runners:

- Put them in **runner groups**, and restrict each group to the repositories and
  workflows that need it. A group controls where a job may run. A label doesn't.
- Require approval before running workflows from outside contributors. Don't
  attach privileged runners to public repositories.
- Keep credentials off the runners, or limit them to what the jobs need. A
  runner will run whatever code reaches it.

In the flake publish workflow, the plan job has your SSH key for private inputs,
and the plan and cache-removal jobs can request OIDC tokens. Leave `plan-runner`
set to a GitHub-hosted label unless that runner's group is restricted as
described above.

The plan job also saves the sources of public flake inputs in a GitHub Actions
cache, which every job of the run restores. Anyone who can read the repository's
Actions caches can read that cache, including pull-request runs that restore the
default branch's caches. The plan job saves a source only when every
`flake.lock` entry with that source has its origin on github.com, and an
anonymous request to each origin succeeds. Such a request sees only public
repositories, whatever networks the runner can reach. The job leaves out inputs
on every other host, including GitHub Enterprise Server, because a request from
the runner cannot prove that another host is public: a self-hosted runner can
reach private networks.

The cache trusts every entry in the default branch's `flake.lock`. That includes
the entries that Nix copies from the lock files of upstream flakes, so the
authors of those flakes can add entries too. A private source that is itself a
`flake.lock` entry is never cached, because its origin refuses the anonymous
request or the job leaves out its path. A source that the evaluation fetches
with credentials, such as with `builtins.fetchGit`, is cached when no
`flake.lock` entry for that source exists and an entry with a public origin
claims its NAR hash. An entry like that needs the private source's NAR hash, and
pull-request runs can then restore the private source from the cache. The jobs
do not trust the cache's contents: Nix takes a source from it only when the
source matches its content address, and otherwise fetches the input from its
origin. Set `flake-input-cache: false` to turn the cache off. See [Reusing flake
input sources between jobs][flake-input-cache].

[flake-input-cache]:
  ./ci/how-it-works.md#reusing-flake-input-sources-between-jobs

## What private caches reveal

A private cache requires read authorisation for every request except `/pubkey`.
Even so, store-path hashes and NAR hashes can still leak through attestations
and logs. Anyone who has a copy of a path's contents can compute its NAR hash
and so recognise the path. See
[What a private cache protects](./use/private-caches.md#what-a-private-cache-protects)
and [Attestations for private caches](./ci/attestation.md#private-caches).

## Reporting a vulnerability

Please report vulnerabilities privately, as described in the
[security policy](../SECURITY.md), and not in public issues.
