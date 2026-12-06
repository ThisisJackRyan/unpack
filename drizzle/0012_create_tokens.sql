ALTER TABLE "readings" ADD COLUMN "create_token" uuid;--> statement-breakpoint
ALTER TABLE "self_readings" ADD COLUMN "create_token" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "readings_class_create_token_unique" ON "readings" USING btree ("class_id","create_token") WHERE "readings"."create_token" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "self_readings_account_create_token_unique" ON "self_readings" USING btree ("account_id","create_token") WHERE "self_readings"."create_token" is not null;
