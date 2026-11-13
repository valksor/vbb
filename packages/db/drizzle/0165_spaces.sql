CREATE TABLE `space_thread_summaries` (
	`thread_id` text PRIMARY KEY NOT NULL,
	`summary` text NOT NULL,
	`source_turn_seq` integer NOT NULL,
	`output_hash` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `spaces` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`brief` text DEFAULT '' NOT NULL,
	`brief_updated_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `spaces_name_idx` ON `spaces` (`name`);--> statement-breakpoint
ALTER TABLE `threads` ADD `space_id` text REFERENCES spaces(id) ON DELETE SET NULL;--> statement-breakpoint
CREATE INDEX `threads_space_archived_deleted_idx` ON `threads` (`space_id`,`archived_at`,`deleted_at`,`id`);