CREATE TABLE "autoreload_policies" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"card_id" uuid NOT NULL,
	"floor" numeric(20, 6) NOT NULL,
	"target" numeric(20, 6) NOT NULL,
	"daily_cap" numeric(20, 6) NOT NULL,
	"max_per_reload" numeric(20, 6) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"permission_id" text NOT NULL,
	"key_nonce" integer NOT NULL,
	"session_key_addr" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "autoreload_runs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"decision" text NOT NULL,
	"balance_usd" numeric(20, 6),
	"amount_usd" numeric(20, 6),
	"user_op_hash" text,
	"tx_hash" text,
	"note" text
);
--> statement-breakpoint
ALTER TABLE "autoreload_policies" ADD CONSTRAINT "autoreload_policies_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autoreload_policies" ADD CONSTRAINT "autoreload_policies_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "autoreload_runs_account_idx" ON "autoreload_runs" USING btree ("account_id","at");