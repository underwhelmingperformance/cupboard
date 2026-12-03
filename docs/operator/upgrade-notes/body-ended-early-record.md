### A new error-level record for narinfo and attestation bodies

The server now logs `response body ended early` at the error level when a
narinfo or attestation body that it sends to a client ends before its declared
length. The record has the operation, the object key, the declared length, the
response's status and the error. Earlier releases logged nothing for such a
body.

The record cannot tell a failed R2 stream from a client that disconnected
partway through the body, so a client that abandons a narinfo request also
leaves one. The push diagnostic counts every error-level record as a failure
record. If you alert on error-level records, expect this record, and filter on
its message when it is not useful to you.
