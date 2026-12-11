CREATE TABLE "deposits" (
	"tx" text NOT NULL,
	"log_index" integer NOT NULL,
	"account_id" uuid NOT NULL,
	"from_addr" text NOT NULL,
	"amount" numeric(20, 6) NOT NULL,
	"block" bigint NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"screened_at" timestamp with time zone,
	CONSTRAINT "deposits_tx_log_index_pk" PRIMARY KEY("tx","log_index")
);
--> statement-breakpoint
CREATE TABLE "risk_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" uuid,
	"kind" text NOT NULL,
	"detail" jsonb NOT NULL,
	"action" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "risk_holds" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"event_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cleared_at" timestamp with time zone,
	"cleared_note" text
);
--> statement-breakpoint
CREATE TABLE "screen_list" (
	"address" text NOT NULL,
	"source" text NOT NULL,
	"label" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "screen_list_address_source_pk" PRIMARY KEY("address","source")
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "last_country" char(2);--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "last_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "deposits" ADD CONSTRAINT "deposits_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_events" ADD CONSTRAINT "risk_events_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_holds" ADD CONSTRAINT "risk_holds_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_holds" ADD CONSTRAINT "risk_holds_event_id_risk_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."risk_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deposits_from_idx" ON "deposits" USING btree ("from_addr");--> statement-breakpoint
CREATE INDEX "deposits_unscreened_idx" ON "deposits" USING btree ("screened_at");--> statement-breakpoint
CREATE INDEX "risk_events_account_idx" ON "risk_events" USING btree ("account_id","at");