### Read probe errors change form

Upgrade the server before, or together with, the CLI and the version of
cupboard's actions that your workflows use. Neither an earlier client against
this server nor a client from this release against an earlier server can tell
the server's typed refusals apart, as the two lists below describe.

The read probes are now part of the server's API contract: `missing-paths`,
`path-info` and `attestation-info` for a cache, and `missing-paths` and
`path-info` for a reuse view. Their requests and successful responses don't
change. Their refusals do:

- An error body is now an oRPC error, with an upper-case `code` such as
  `READ_SCOPE_CHANGED`, `NARINFO_TOO_LARGE` or `CANDIDATE_BUDGET_EXCEEDED`. The
  store path or hash that the error concerns is in `data`. Earlier releases sent
  `{code, message}` with codes such as `scope-changed`.
- A request without a usable credential gets 401 with a Bearer challenge, not a
  Basic one. A credential that is valid but doesn't grant content reads of the
  cache or reuse view gets 403.
- A probe of a reuse view that doesn't exist needs a credential that covers the
  view. Without one, it gets 401. Earlier releases reported every path as
  missing.

A CLI or an actions release from before this release reads the old error bodies.
Against the new server, its successful probes keep working, but it can't tell
typed refusals apart:

- Closure discovery, in `cupboard build-push`, `cupboard plan dependencies` and
  the publish workflows, reports a metadata page that is too large, or a narinfo
  that is too large, as a cache that returned an invalid response. A reuse view
  whose page has too many candidate narinfos makes the discovery fail; a current
  client splits the page and continues.
- `cupboard attest status` reports an oversized request and an oversized or
  invalid attestation list as an unexpected HTTP error, without its advice for
  the request or the list.

A scope change during discovery still has status 409, and the earlier releases
still report it as a changed cache.

Upgrading the CLI and the actions to this release fixes these reports. The
actions refuse a CLI older than v0.0.56, so a workflow that pins an earlier CLI
with `cupboard-version` fails before it starts work until you update the pin.

A CLI or an actions release from this release reads only the new error bodies.
Against a server from an earlier release, its successful probes keep working,
but it can't tell that server's typed refusals apart:

- Closure discovery, in `cupboard build-push`, `cupboard plan dependencies` and
  the publish workflows, reports a metadata page that is too large, or a narinfo
  that is too large, as a page that the cache could not serve, without the
  advice for either. A reuse view whose page has too many candidate narinfos
  makes the discovery fail, because the client does not recognise the refusal
  and does not split the page.
- `cupboard attest status` reports an oversized request and an oversized or
  invalid attestation list as an unexpected HTTP error, without its advice for
  the request or the list.

A scope change still has status 409, and this release still reports it as a
changed cache. Upgrading the server fixes these reports.
