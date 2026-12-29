### NAR promotion telemetry on a span

The tenant Worker no longer logs `nar promotion finished`. It records a
`nar-promotion` span instead, with the same facts as `cupboard.promotion.*`
attributes. A saved Workers Logs query, dashboard or alert that matches the
removed record stops matching after the upgrade. Query the span instead. Spans
are sampled with their trace, so with the default trace sampling rate of 5%
Cloudflare records about one promotion in 20. The `nar promotion attempt failed`
record is still logged. [Running a deployment][running] describes the
attributes.

[running]: ../running.md#logs
