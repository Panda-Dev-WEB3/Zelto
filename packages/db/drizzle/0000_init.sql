CREATE TABLE "accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"address" text NOT NULL,
	"number" char(8),
	"device_pubkey" "bytea",
	"tier" smallint DEFAULT 0 NOT NULL,
	"frozen" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "accounts_address_unique" UNIQUE("address"),
	CONSTRAINT "accounts_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "auth_challenges" (
	"nonce" text PRIMARY KEY NOT NULL,
	"address" text NOT NULL,
	"message" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "cashback_claims" (
	"epoch" bigint NOT NULL,
	"account" text NOT NULL,
	"amount" numeric(20, 6) NOT NULL,
	"tx" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "cashback_claims_epoch_account_pk" PRIMARY KEY("epoch","account")
);
--> statement-breakpoint
CREATE TABLE "cashback_epochs" (
	"epoch" bigint PRIMARY KEY NOT NULL,
	"root" text NOT NULL,
	"total" numeric(20, 6) NOT NULL,
	"claimed" numeric(20, 6) DEFAULT '0' NOT NULL,
	"status" text NOT NULL,
	"posted_tx" text NOT NULL,
	"claimable_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chain_logs" (
	"chain_id" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"block_time" timestamp with time zone NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"address" text NOT NULL,
	"contract" text NOT NULL,
	"event" text NOT NULL,
	"args" jsonb NOT NULL,
	"finalized" boolean DEFAULT false NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chain_logs_chain_id_tx_hash_log_index_pk" PRIMARY KEY("chain_id","tx_hash","log_index")
);
--> statement-breakpoint
CREATE TABLE "fees" (
	"order_id" bigint PRIMARY KEY NOT NULL,
	"amount" numeric(20, 6) NOT NULL,
	"fill_tx" text NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "indexer_state" (
	"chain_id" integer PRIMARY KEY NOT NULL,
	"next_block" bigint NOT NULL,
	"finalized_block" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reload_orders" (
	"id" bigint PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"card_ref" text NOT NULL,
	"amount" numeric(20, 6) NOT NULL,
	"fee" numeric(20, 6) NOT NULL,
	"status" text NOT NULL,
	"provider_ref_hash" text,
	"opened_tx" text NOT NULL,
	"opened_block" bigint NOT NULL,
	"settled_tx" text,
	"deadline" timestamp with time zone NOT NULL,
	"auto" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stakes" (
	"account" text PRIMARY KEY NOT NULL,
	"amount" numeric(38, 18) NOT NULL,
	"locked_until" timestamp with time zone NOT NULL,
	"updated_tx" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fees" ADD CONSTRAINT "fees_order_id_reload_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."reload_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reload_orders" ADD CONSTRAINT "reload_orders_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chain_logs_block_idx" ON "chain_logs" USING btree ("chain_id","block_number");--> statement-breakpoint
CREATE INDEX "reload_orders_account_idx" ON "reload_orders" USING btree ("account_id");