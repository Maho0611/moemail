ALTER TABLE `domain` ADD `cleanup_attempts` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `domain` ADD `cleanup_next_attempt_at` integer;--> statement-breakpoint
ALTER TABLE `domain` ADD `cleanup_started_at` integer;--> statement-breakpoint
ALTER TABLE `domain` ADD `cleanup_last_error` text;--> statement-breakpoint
CREATE INDEX `domain_cleanup_queue_idx` ON `domain` (`cleanup_policy`,`status`,`cleanup_after`);--> statement-breakpoint
CREATE INDEX `domain_cleanup_retry_idx` ON `domain` (`cleanup_policy`,`status`,`cleanup_next_attempt_at`);