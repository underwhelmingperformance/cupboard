CREATE TABLE `cache_idle_close` (
	`cache_id` integer PRIMARY KEY NOT NULL,
	`idle_seconds` integer NOT NULL,
	`due_at` text
);
--> statement-breakpoint
CREATE INDEX `cache_idle_close_due_at_idx` ON `cache_idle_close` (`due_at`) WHERE "cache_idle_close"."due_at" IS NOT NULL;
