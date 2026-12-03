### Concurrent uploads of a path with different contents

When several pushes upload the same store path with different contents, the
server now stores the first upload once it has verified it, or a later upload if
the first one fails verification. It tells each other push that the cache keeps
the stored upload's copy. A push then applies its divergence rules, as for a
path that the cache already served: it keeps the cache's copy and reports the
divergence, or fails the path with `fail-on-divergence`. Before, every later
upload failed with an `absent` verdict, even before the first upload was
verified.

The new verdict needs a `cupboard` CLI from this release. Upgrade the CLI that
your workflows use, or move them to the release's actions. An earlier CLI
receives `absent` for such a path, as before, and can report it as an upload
that did not verify. The server now sends that verdict only once the cache
serves the stored upload's copy, so running the job again finds the path in the
cache and reports the divergence.
