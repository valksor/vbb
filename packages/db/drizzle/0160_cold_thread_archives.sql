CREATE TABLE `cold_thread_archives` (
	`thread_id` text PRIMARY KEY NOT NULL,
	`format_version` integer NOT NULL,
	`data_version` integer NOT NULL,
	`digest` text NOT NULL,
	`relative_path` text NOT NULL,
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
CREATE INDEX `cold_thread_archives_eligibility_idx` ON `cold_thread_archives` (`state`,`next_move_at`,`next_retry_at`,`thread_id`);--> statement-breakpoint
CREATE INDEX `cold_thread_archives_state_idx` ON `cold_thread_archives` (`state`,`thread_id`);