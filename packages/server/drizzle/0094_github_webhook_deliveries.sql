CREATE TABLE `github_webhook_delivery` (
	`payload_sha256` text NOT NULL,
	`delivery_id` text NOT NULL,
	`hook_id` text,
	`access_key_id` text NOT NULL,
	`event` text NOT NULL,
	`repository_id` text NOT NULL,
	`repository_name` text,
	`pull_request` integer,
	`merged` integer,
	`closed_at` text,
	`received_at` text NOT NULL,
	`processed_at` text NOT NULL,
	`attempts` integer NOT NULL,
	`key_slot` text NOT NULL,
	`outcome` text NOT NULL,
	`cache_name` text,
	`detail` text,
	`correlation_json` text NOT NULL,
	PRIMARY KEY(`payload_sha256`, `access_key_id`)
);
--> statement-breakpoint
CREATE INDEX `github_webhook_delivery_received_idx` ON `github_webhook_delivery` (`received_at`,`payload_sha256`,`access_key_id`);--> statement-breakpoint
CREATE INDEX `github_webhook_delivery_repository_idx` ON `github_webhook_delivery` (`repository_id`,`received_at`,`payload_sha256`,`access_key_id`);--> statement-breakpoint
ALTER TABLE `cache_identity` ADD `reopened_at` text;
