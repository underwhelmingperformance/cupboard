PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_access_key` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text DEFAULT 'bearer' NOT NULL,
	`secret_hash` text,
	`grants_json` text,
	`actor_json` text,
	`grant_templates_json` text,
	`secret_version` integer,
	`parent_kind` text,
	`parent_id` text,
	`root_identity_json` text NOT NULL,
	`root_rule` text,
	`creator_subject` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text,
	`session_above` integer DEFAULT false NOT NULL,
	CONSTRAINT "access_key_parent_check" CHECK(("__new_access_key"."parent_kind" IS NULL) = ("__new_access_key"."parent_id" IS NULL)),
	CONSTRAINT "access_key_kind_check" CHECK(("__new_access_key"."kind" = 'bearer' AND "__new_access_key"."secret_hash" IS NOT NULL AND "__new_access_key"."grants_json" IS NOT NULL AND "__new_access_key"."actor_json" IS NULL AND "__new_access_key"."grant_templates_json" IS NULL AND "__new_access_key"."secret_version" IS NULL) OR ("__new_access_key"."kind" = 'webhook' AND "__new_access_key"."secret_hash" IS NULL AND "__new_access_key"."grants_json" IS NULL AND "__new_access_key"."actor_json" IS NOT NULL AND "__new_access_key"."grant_templates_json" IS NOT NULL AND "__new_access_key"."secret_version" IS NOT NULL))
);
--> statement-breakpoint
INSERT INTO `__new_access_key`("id", "secret_hash", "grants_json", "parent_kind", "parent_id", "root_identity_json", "root_rule", "creator_subject", "created_at", "expires_at", "session_above") SELECT "id", "secret_hash", "grants_json", "parent_kind", "parent_id", "root_identity_json", "root_rule", "creator_subject", "created_at", "expires_at", "session_above" FROM `access_key`;--> statement-breakpoint
DROP TABLE `access_key`;--> statement-breakpoint
ALTER TABLE `__new_access_key` RENAME TO `access_key`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `access_key_subject_origin_idx` ON `access_key` (`creator_subject`) WHERE "access_key"."session_above" = 0;--> statement-breakpoint
CREATE INDEX `access_key_expires_at_idx` ON `access_key` (`expires_at`,`id`) WHERE "access_key"."expires_at" IS NOT NULL;--> statement-breakpoint
CREATE TRIGGER `access_key_state_insert`
AFTER INSERT ON `access_key`
BEGIN
	INSERT INTO `access_key_state` (`id`, `key_count`)
	VALUES (1, 1)
	ON CONFLICT (`id`) DO UPDATE SET `key_count` = `key_count` + 1;
END;
--> statement-breakpoint
CREATE TRIGGER `access_key_state_delete`
AFTER DELETE ON `access_key`
BEGIN
	UPDATE `access_key_state` SET `key_count` = `key_count` - 1 WHERE `id` = 1;
END;
