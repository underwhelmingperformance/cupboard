### Private reads can fail while the deploy runs

The control Worker now asks the tenant's Durable Object to verify an access
token and return its grants, and decides a read of a private cache itself. The
Durable Object no longer answers the earlier question, whether a token may read
a cache. The two Workers therefore have to run the same build.

A deploy uploads the control Worker and the tenant Worker one after the other.
Until both have the new build, a read of a private cache that presents an access
token can fail with a server error, which Nix, the CLI and the Actions report as
a failed read. Reads that present an access key, and reads of public caches, are
not affected. The failures stop once the deploy has uploaded both Workers, so no
step is needed after the upgrade.

The same failures happen if you roll back to an earlier release, until both
Workers run the earlier build.
