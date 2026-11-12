CREATE TABLE `cold_archive_obsolete_files` (
	`relative_path` text PRIMARY KEY NOT NULL,
	`thread_id` text NOT NULL,
	`obsoleted_at` integer NOT NULL,
	`delete_attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`last_error` text
);
--> statement-breakpoint
CREATE INDEX `cold_archive_obsolete_files_due_idx` ON `cold_archive_obsolete_files` (`next_attempt_at`,`relative_path`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_cold_thread_archives` (
	`thread_id` text PRIMARY KEY NOT NULL,
	`format_version` integer NOT NULL,
	`data_version` integer NOT NULL,
	`digest` text NOT NULL,
	`relative_path` text,
	`state` text DEFAULT 'hot' NOT NULL,
	`row_count` integer NOT NULL,
	`first_sequence` integer NOT NULL,
	`last_sequence` integer NOT NULL,
	`uncompressed_bytes` integer NOT NULL,
	`max_line_bytes` integer,
	`moved_bytes` integer DEFAULT 0 NOT NULL,
	`restored_bytes` integer DEFAULT 0 NOT NULL,
	`last_history_access_at` integer,
	`next_move_at` integer,
	`next_retry_at` integer,
	`last_failure` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_cold_thread_archives`("thread_id", "format_version", "data_version", "digest", "relative_path", "state", "row_count", "first_sequence", "last_sequence", "uncompressed_bytes", "max_line_bytes", "moved_bytes", "restored_bytes", "last_history_access_at", "next_move_at", "next_retry_at", "last_failure", "created_at", "updated_at") SELECT "thread_id", "format_version", "data_version", "digest", "relative_path", "state", "row_count", "first_sequence", "last_sequence", "uncompressed_bytes", "max_line_bytes", "moved_bytes", "restored_bytes", "last_history_access_at", "next_move_at", "next_retry_at", "last_failure", "created_at", "updated_at" FROM `cold_thread_archives`;--> statement-breakpoint
DROP TABLE `cold_thread_archives`;--> statement-breakpoint
ALTER TABLE `__new_cold_thread_archives` RENAME TO `cold_thread_archives`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `cold_thread_archives_eligibility_idx` ON `cold_thread_archives` (`state`,`next_move_at`,`next_retry_at`,`thread_id`);--> statement-breakpoint
CREATE INDEX `cold_thread_archives_state_idx` ON `cold_thread_archives` (`state`,`thread_id`);--> statement-breakpoint
INSERT OR IGNORE INTO `cold_archive_obsolete_files` (`relative_path`, `thread_id`, `obsoleted_at`, `delete_attempts`, `next_attempt_at`, `last_error`)
SELECT `relative_path`, `thread_id`, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER), 0, 0, NULL
FROM `cold_thread_archives`
WHERE `state` = 'hot' AND `relative_path` IS NOT NULL;--> statement-breakpoint
UPDATE `cold_thread_archives` SET `relative_path` = NULL WHERE `state` = 'hot';--> statement-breakpoint
CREATE TRIGGER `cold_thread_archives_after_path_release`
AFTER UPDATE OF `relative_path` ON `cold_thread_archives`
WHEN OLD.`relative_path` IS NOT NULL AND (NEW.`relative_path` IS NULL OR NEW.`relative_path` <> OLD.`relative_path`)
BEGIN
  INSERT OR IGNORE INTO `cold_archive_obsolete_files` (`relative_path`, `thread_id`, `obsoleted_at`, `delete_attempts`, `next_attempt_at`, `last_error`)
  VALUES (OLD.`relative_path`, OLD.`thread_id`, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER), 0, 0, NULL);
END;--> statement-breakpoint
CREATE TRIGGER `cold_thread_archives_after_delete`
AFTER DELETE ON `cold_thread_archives`
WHEN OLD.`relative_path` IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO `cold_archive_obsolete_files` (`relative_path`, `thread_id`, `obsoleted_at`, `delete_attempts`, `next_attempt_at`, `last_error`)
  VALUES (OLD.`relative_path`, OLD.`thread_id`, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER), 0, 0, NULL);
END;
