### Plan archives use post-quantum identities

From this release, the tenant issues a post-quantum hybrid (ML-KEM-768 + X25519)
age identity for each plan archive, instead of an X25519 identity. Plan archives
are encrypted to the new recipients, which are about 2,000 characters long.

#### CI jobs

Update the cupboard actions and reusable workflows to this release before, or at
the same time as, deploying the new server. An older action refuses the
post-quantum recipient the tenant now issues, so the plan job fails before
uploading anything.

A ticket issued before the upgrade still redeems afterwards, until it expires 24
hours after issue, and the archive encrypted for it still decrypts with the new
actions. Rolling the server back is also safe: the older server returns a stored
post-quantum identity unchanged, and the new actions accept the X25519
identities it issues.
