CREATE TABLE `login_attempts` (
	`id` int AUTO_INCREMENT NOT NULL,
	`ip` varchar(64) NOT NULL,
	`count` int NOT NULL DEFAULT 0,
	`windowStart` timestamp NOT NULL,
	`lockedUntil` timestamp,
	CONSTRAINT `login_attempts_id` PRIMARY KEY(`id`)
);
