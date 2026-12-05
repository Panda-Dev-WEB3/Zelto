CREATE TABLE "card_txns" (
	"id" text PRIMARY KEY NOT NULL,
	"card_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"type" text NOT NULL,
	"is_credit" boolean NOT NULL,
	"amount" numeric(20, 6) NOT NULL,
	"currency" char(3) NOT NULL,
	"mcc" char(4),
	"merchant" text,
	"status" text NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cashback_leaves" (
	"epoch" bigint NOT NULL,
	"account_id" uuid NOT NULL,
	"address" text NOT NULL,
	"amount" numeric(20, 6) NOT NULL,
	"spend" numeric(20, 6) NOT NULL,
	"tier" smallint NOT NULL,
	"rate_bps" integer NOT NULL,
	"basis" text NOT NULL,
	"proof" jsonb NOT NULL,
	CONSTRAINT "cashback_leaves_epoch_account_id_pk" PRIMARY KEY("epoch","account_id")
);
--> statement-breakpoint
CREATE TABLE "cashback_runs" (
	"epoch" bigint PRIMARY KEY NOT NULL,
	"week_start" timestamp with time zone NOT NULL,
	"week_end" timestamp with time zone NOT NULL,
	"pool_available" numeric(20, 6) NOT NULL,
	"total_raw" numeric(20, 6) NOT NULL,
	"total" numeric(20, 6) NOT NULL,
	"scale_ppm" integer NOT NULL,
	"root" text NOT NULL,
	"leaves_csv" text NOT NULL,
	"status" text NOT NULL,
	"post_tx" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "card_txns" ADD CONSTRAINT "card_txns_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cashback_leaves" ADD CONSTRAINT "cashback_leaves_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "card_txns_card_at_idx" ON "card_txns" USING btree ("card_id","at");