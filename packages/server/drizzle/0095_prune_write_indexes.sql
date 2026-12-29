DROP INDEX `narinfo_deletion_reference_cutoff_idx`;--> statement-breakpoint
DROP INDEX `narinfo_deletion_path_nar_idx`;--> statement-breakpoint
DROP INDEX `pending_upload_settle_retry_after_idx`;--> statement-breakpoint
DROP INDEX `pending_upload_recorded_verdict_idx`;--> statement-breakpoint
DROP INDEX `pending_upload_verdict_idx`;--> statement-breakpoint
CREATE INDEX `pending_upload_verdict_idx` ON `pending_upload` (`verdict`) WHERE "pending_upload"."verdict" = 'pending' OR "pending_upload"."verdict" = 'committing';
