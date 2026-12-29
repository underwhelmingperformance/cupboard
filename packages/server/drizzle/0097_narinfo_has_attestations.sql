ALTER TABLE `narinfo_deletion` ADD `has_attestations` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `narinfo` ADD `has_attestations` integer DEFAULT true NOT NULL;
