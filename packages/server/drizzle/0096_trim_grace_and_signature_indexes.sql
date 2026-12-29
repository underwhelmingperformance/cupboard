DROP TRIGGER `retention_grace_by_deadline_insert`;--> statement-breakpoint
DROP TRIGGER `retention_grace_by_deadline_update`;--> statement-breakpoint
DROP TRIGGER `retention_grace_by_deadline_delete`;--> statement-breakpoint
DROP TABLE `retention_grace_by_deadline`;--> statement-breakpoint
CREATE INDEX `retention_grace_cache_deadline_idx` ON `retention_grace` (`cache_id`,`retain_until`);--> statement-breakpoint
-- Releases up to v0.0.57 read `retention_grace_by_deadline`, and refuse to
-- collect unless triggers with these three names exist. The view and its
-- triggers let those releases run after a rollback. No write to
-- `retention_grace` fires the triggers.
CREATE VIEW `retention_grace_by_deadline` AS
SELECT `cache_id`, `retain_until`, `store_path_hash` FROM `retention_grace`;--> statement-breakpoint
CREATE TRIGGER `retention_grace_by_deadline_insert`
INSTEAD OF INSERT ON `retention_grace_by_deadline`
BEGIN
	SELECT 1;
END;--> statement-breakpoint
CREATE TRIGGER `retention_grace_by_deadline_update`
INSTEAD OF UPDATE ON `retention_grace_by_deadline`
BEGIN
	SELECT 1;
END;--> statement-breakpoint
CREATE TRIGGER `retention_grace_by_deadline_delete`
INSTEAD OF DELETE ON `retention_grace_by_deadline`
BEGIN
	SELECT 1;
END;--> statement-breakpoint
UPDATE `cache_listing_projection_migration`
SET `grace_cursor` = `grace_initial_rowid_high_water`, `grace_complete` = 1
WHERE NOT `grace_complete`;--> statement-breakpoint
DROP INDEX `narinfo_pending_signature_generation_idx`;--> statement-breakpoint
CREATE INDEX `narinfo_pending_signature_generation_idx` ON `narinfo` (`pending_signature_generation`,`signature_generation`,`cache_id`,`store_path_hash`) WHERE "narinfo"."pending_signature_generation" IS NOT NULL;
