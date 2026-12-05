CREATE TABLE "payments" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"from_account_id" uuid NOT NULL,
	"to_account_id" uuid,
	"to_address" text NOT NULL,
	"from_number" integer,
	"to_number" integer NOT NULL,
	"amount" numeric(20, 6) NOT NULL,
	"tx_hash" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_tx_hash_unique" UNIQUE("tx_hash")
);
--> statement-breakpoint
ALTER TABLE "passkeys" ADD COLUMN "slot" text DEFAULT 'primary' NOT NULL;--> statement-breakpoint
ALTER TABLE "passkeys" ADD COLUMN "pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_from_account_id_accounts_id_fk" FOREIGN KEY ("from_account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_to_account_id_accounts_id_fk" FOREIGN KEY ("to_account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payments_from_idx" ON "payments" USING btree ("from_account_id","at");--> statement-breakpoint
CREATE INDEX "payments_to_idx" ON "payments" USING btree ("to_account_id","at");