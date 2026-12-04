CREATE TABLE "card_topups" (
	"order_id" bigint PRIMARY KEY NOT NULL,
	"card_id" uuid,
	"status" text NOT NULL,
	"credit_cents" bigint,
	"invoice_cents" bigint,
	"topup_id" text,
	"payment_id" text,
	"invoice" jsonb,
	"paid_at" timestamp with time zone,
	"provider_tx_id" text,
	"fill_tx" text,
	"note" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_card_id" text NOT NULL,
	"card_ref" text NOT NULL,
	"salt" text NOT NULL,
	"status" text NOT NULL,
	"last4" char(4),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cards_provider_card_id_unique" UNIQUE("provider_card_id"),
	CONSTRAINT "cards_card_ref_unique" UNIQUE("card_ref")
);
--> statement-breakpoint
CREATE TABLE "provider_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"event_id" text NOT NULL,
	"type" text NOT NULL,
	"provider_card_id" text,
	"payment_id" text,
	"topup_id" text,
	"transaction_id" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "card_topups" ADD CONSTRAINT "card_topups_order_id_reload_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."reload_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_topups" ADD CONSTRAINT "card_topups_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cards" ADD CONSTRAINT "cards_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "provider_events_dedupe" ON "provider_events" USING btree ("provider","event_id");