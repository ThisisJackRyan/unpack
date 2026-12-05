ALTER TABLE "readings" ADD COLUMN "questions_claim_token" uuid;--> statement-breakpoint
ALTER TABLE "readings" ADD COLUMN "questions_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "readings" ADD COLUMN "questions_error" text;