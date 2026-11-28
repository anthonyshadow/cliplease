CREATE TYPE "public"."auto_renew_off_reason" AS ENUM('buyer_turned_off', 'price_increase_declined', 'price_increase_not_answered', 'payment_failed', 'creator_unavailable', 'video_unavailable', 'license_revoked');--> statement-breakpoint
CREATE TYPE "public"."license_request_origin" AS ENUM('checkout', 'auto_renewal', 'manual_renewal');--> statement-breakpoint
CREATE TYPE "public"."renewal_consent_kind" AS ENUM('auto_renew_on', 'auto_renew_off', 'price_accepted', 'price_declined', 'manual_renewal');--> statement-breakpoint
CREATE TYPE "public"."renewal_plan_status" AS ENUM('active', 'reserved', 'ended');--> statement-breakpoint
CREATE TYPE "public"."renewal_price_direction" AS ENUM('increase', 'decrease');--> statement-breakpoint
CREATE TYPE "public"."renewal_proposal_status" AS ENUM('scheduled', 'pending', 'accepted', 'declined', 'expired', 'applied', 'superseded');--> statement-breakpoint
CREATE TYPE "public"."renewal_reservation_reason" AS ENUM('price_increase_not_accepted', 'payment_failed', 'creator_unavailable');--> statement-breakpoint
CREATE TYPE "public"."renewal_reservation_status" AS ENUM('active', 'converted', 'expired', 'canceled');--> statement-breakpoint
CREATE TABLE "renewal_consent" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"renewal_plan_id" uuid,
	"license_request_id" uuid,
	"renewal_price_proposal_id" uuid,
	"kind" "renewal_consent_kind" NOT NULL,
	"text_version" text NOT NULL,
	"currency" "currency" NOT NULL,
	"shown_license_price_cents" integer,
	"shown_platform_fee_cents" integer,
	"shown_amount_total_cents" integer,
	"shown_renewal_date" timestamp with time zone,
	"user_id" text NOT NULL,
	"ip" "inet",
	"user_agent" text,
	"stripe_checkout_session_id" text,
	"card_last4" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "renewal_consent_target" CHECK ("renewal_consent"."renewal_plan_id" is not null or "renewal_consent"."license_request_id" is not null),
	CONSTRAINT "renewal_consent_text_version" CHECK ("renewal_consent"."text_version" ~ '^[a-z-]+-v[0-9]+$')
);
--> statement-breakpoint
CREATE TABLE "renewal_plan" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"creator_id" uuid NOT NULL,
	"video_id" uuid NOT NULL,
	"first_license_request_id" uuid NOT NULL,
	"current_license_id" uuid NOT NULL,
	"currency" "currency" NOT NULL,
	"buyer_email" text NOT NULL,
	"status" "renewal_plan_status" DEFAULT 'active' NOT NULL,
	"auto_renew" boolean DEFAULT false NOT NULL,
	"auto_renew_off_reason" "auto_renew_off_reason",
	"auto_renew_changed_at" timestamp with time zone,
	"renewal_license_price_cents" integer NOT NULL,
	"renewal_platform_fee_cents" integer NOT NULL,
	"renewal_amount_total_cents" integer NOT NULL,
	"renewal_platform_fee_bps" integer NOT NULL,
	"renewal_platform_fee_min_cents" integer NOT NULL,
	"stripe_customer_id" text,
	"stripe_payment_method_id" text,
	"card_brand" text,
	"card_last4" text,
	"card_exp_month" smallint,
	"card_exp_year" smallint,
	"card_reconfirm_required_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "renewal_plan_amounts" CHECK ("renewal_plan"."renewal_amount_total_cents" = "renewal_plan"."renewal_license_price_cents" + "renewal_plan"."renewal_platform_fee_cents"
    and "renewal_plan"."renewal_amount_total_cents" between 50 and 99999999 and "renewal_plan"."renewal_license_price_cents" >= 1000
    and "renewal_plan"."renewal_platform_fee_bps" between 0 and 5000 and "renewal_plan"."renewal_platform_fee_min_cents" between 0 and 10000),
	CONSTRAINT "renewal_plan_off_reason" CHECK (not "renewal_plan"."auto_renew" or "renewal_plan"."auto_renew_off_reason" is null),
	CONSTRAINT "renewal_plan_card_fields" CHECK ("renewal_plan"."stripe_payment_method_id" is null or "renewal_plan"."stripe_customer_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "renewal_price_proposal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"renewal_plan_id" uuid NOT NULL,
	"creator_id" uuid NOT NULL,
	"license_id" uuid NOT NULL,
	"currency" "currency" NOT NULL,
	"direction" "renewal_price_direction" NOT NULL,
	"old_license_price_cents" integer NOT NULL,
	"new_license_price_cents" integer NOT NULL,
	"new_platform_fee_cents" integer NOT NULL,
	"new_amount_total_cents" integer NOT NULL,
	"platform_fee_bps" integer NOT NULL,
	"platform_fee_min_cents" integer NOT NULL,
	"status" "renewal_proposal_status" DEFAULT 'pending' NOT NULL,
	"inside_lock" boolean NOT NULL,
	"proposed_at" timestamp with time zone NOT NULL,
	"window_starts_at" timestamp with time zone,
	"respond_by" timestamp with time zone,
	"responded_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "renewal_price_proposal_amounts" CHECK ("renewal_price_proposal"."new_amount_total_cents" = "renewal_price_proposal"."new_license_price_cents" + "renewal_price_proposal"."new_platform_fee_cents"
    and "renewal_price_proposal"."new_amount_total_cents" <= 99999999 and "renewal_price_proposal"."new_license_price_cents" >= 1000),
	CONSTRAINT "renewal_price_proposal_direction" CHECK ("renewal_price_proposal"."new_license_price_cents" <> "renewal_price_proposal"."old_license_price_cents"
    and ("renewal_price_proposal"."direction" = 'increase') = ("renewal_price_proposal"."new_license_price_cents" > "renewal_price_proposal"."old_license_price_cents")),
	CONSTRAINT "renewal_price_proposal_window" CHECK ("renewal_price_proposal"."status" not in ('pending','expired')
    or ("renewal_price_proposal"."window_starts_at" is not null and "renewal_price_proposal"."respond_by" > "renewal_price_proposal"."window_starts_at"))
);
--> statement-breakpoint
CREATE TABLE "renewal_reservation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"renewal_plan_id" uuid NOT NULL,
	"video_id" uuid NOT NULL,
	"creator_id" uuid NOT NULL,
	"ended_license_id" uuid NOT NULL,
	"currency" "currency" NOT NULL,
	"reason" "renewal_reservation_reason" NOT NULL,
	"status" "renewal_reservation_status" DEFAULT 'active' NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"license_price_cents" integer NOT NULL,
	"platform_fee_cents" integer NOT NULL,
	"amount_total_cents" integer NOT NULL,
	"platform_fee_bps" integer NOT NULL,
	"platform_fee_min_cents" integer NOT NULL,
	"converted_license_request_id" uuid,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "renewal_reservation_window" CHECK ("renewal_reservation"."ends_at" > "renewal_reservation"."starts_at"),
	CONSTRAINT "renewal_reservation_amounts" CHECK ("renewal_reservation"."amount_total_cents" = "renewal_reservation"."license_price_cents" + "renewal_reservation"."platform_fee_cents"
    and "renewal_reservation"."amount_total_cents" between 50 and 99999999 and "renewal_reservation"."license_price_cents" >= 1000
    and "renewal_reservation"."platform_fee_bps" between 0 and 5000 and "renewal_reservation"."platform_fee_min_cents" between 0 and 10000),
	CONSTRAINT "renewal_reservation_converted_fields" CHECK (("renewal_reservation"."status" = 'converted') = ("renewal_reservation"."converted_license_request_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "email_log" DROP CONSTRAINT "email_log_entity_type";--> statement-breakpoint
ALTER TABLE "license" ADD COLUMN "renewal_plan_id" uuid;--> statement-breakpoint
ALTER TABLE "license" ADD COLUMN "renews_license_id" uuid;--> statement-breakpoint
ALTER TABLE "license_request" ADD COLUMN "origin" "license_request_origin" DEFAULT 'checkout' NOT NULL;--> statement-breakpoint
ALTER TABLE "license_request" ADD COLUMN "renewal_plan_id" uuid;--> statement-breakpoint
ALTER TABLE "license_request" ADD COLUMN "renews_license_id" uuid;--> statement-breakpoint
ALTER TABLE "license_request" ADD COLUMN "renewal_reservation_id" uuid;--> statement-breakpoint
ALTER TABLE "license_request" ADD COLUMN "auto_renew_opt_in" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "license_request" ADD COLUMN "stripe_customer_id" text;--> statement-breakpoint
ALTER TABLE "license_request" ADD COLUMN "renewal_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "license_request" ADD COLUMN "renewal_next_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "license_request" ADD COLUMN "renewal_buyer_action_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "license_request" ADD COLUMN "renewal_last_decline_code" text;--> statement-breakpoint
ALTER TABLE "license_request" ADD COLUMN "renewal_closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "renewal_consent" ADD CONSTRAINT "renewal_consent_renewal_plan_id_renewal_plan_id_fk" FOREIGN KEY ("renewal_plan_id") REFERENCES "public"."renewal_plan"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_consent" ADD CONSTRAINT "renewal_consent_license_request_id_license_request_id_fk" FOREIGN KEY ("license_request_id") REFERENCES "public"."license_request"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_consent" ADD CONSTRAINT "renewal_consent_renewal_price_proposal_id_renewal_price_proposal_id_fk" FOREIGN KEY ("renewal_price_proposal_id") REFERENCES "public"."renewal_price_proposal"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_plan" ADD CONSTRAINT "renewal_plan_first_license_request_id_license_request_id_fk" FOREIGN KEY ("first_license_request_id") REFERENCES "public"."license_request"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_plan" ADD CONSTRAINT "renewal_plan_current_license_id_license_id_fk" FOREIGN KEY ("current_license_id") REFERENCES "public"."license"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_plan" ADD CONSTRAINT "renewal_plan_video_fk" FOREIGN KEY ("video_id","creator_id") REFERENCES "public"."video"("id","creator_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_price_proposal" ADD CONSTRAINT "renewal_price_proposal_renewal_plan_id_renewal_plan_id_fk" FOREIGN KEY ("renewal_plan_id") REFERENCES "public"."renewal_plan"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_price_proposal" ADD CONSTRAINT "renewal_price_proposal_creator_id_creator_profile_id_fk" FOREIGN KEY ("creator_id") REFERENCES "public"."creator_profile"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_price_proposal" ADD CONSTRAINT "renewal_price_proposal_license_id_license_id_fk" FOREIGN KEY ("license_id") REFERENCES "public"."license"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_reservation" ADD CONSTRAINT "renewal_reservation_renewal_plan_id_renewal_plan_id_fk" FOREIGN KEY ("renewal_plan_id") REFERENCES "public"."renewal_plan"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_reservation" ADD CONSTRAINT "renewal_reservation_ended_license_id_license_id_fk" FOREIGN KEY ("ended_license_id") REFERENCES "public"."license"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_reservation" ADD CONSTRAINT "renewal_reservation_converted_license_request_id_license_request_id_fk" FOREIGN KEY ("converted_license_request_id") REFERENCES "public"."license_request"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_reservation" ADD CONSTRAINT "renewal_reservation_video_fk" FOREIGN KEY ("video_id","creator_id") REFERENCES "public"."video"("id","creator_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "renewal_consent_plan_idx" ON "renewal_consent" USING btree ("renewal_plan_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "renewal_plan_first_request_uidx" ON "renewal_plan" USING btree ("first_license_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "renewal_plan_current_license_uidx" ON "renewal_plan" USING btree ("current_license_id");--> statement-breakpoint
CREATE INDEX "renewal_plan_video_status_idx" ON "renewal_plan" USING btree ("video_id","status");--> statement-breakpoint
CREATE INDEX "renewal_plan_buyer_email_idx" ON "renewal_plan" USING btree ("buyer_email");--> statement-breakpoint
CREATE INDEX "renewal_plan_customer_idx" ON "renewal_plan" USING btree ("stripe_customer_id");--> statement-breakpoint
CREATE INDEX "renewal_plan_payment_method_idx" ON "renewal_plan" USING btree ("stripe_payment_method_id");--> statement-breakpoint
CREATE UNIQUE INDEX "renewal_price_proposal_open_uidx" ON "renewal_price_proposal" USING btree ("renewal_plan_id") WHERE "renewal_price_proposal"."status" in ('scheduled','pending','expired');--> statement-breakpoint
CREATE INDEX "renewal_price_proposal_due_idx" ON "renewal_price_proposal" USING btree ("respond_by") WHERE "renewal_price_proposal"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "renewal_reservation_video_active_uidx" ON "renewal_reservation" USING btree ("video_id") WHERE "renewal_reservation"."status" = 'active';--> statement-breakpoint
CREATE INDEX "renewal_reservation_due_idx" ON "renewal_reservation" USING btree ("ends_at") WHERE "renewal_reservation"."status" = 'active';--> statement-breakpoint
ALTER TABLE "license" ADD CONSTRAINT "license_renewal_plan_id_renewal_plan_id_fk" FOREIGN KEY ("renewal_plan_id") REFERENCES "public"."renewal_plan"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "license" ADD CONSTRAINT "license_renews_license_id_license_id_fk" FOREIGN KEY ("renews_license_id") REFERENCES "public"."license"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "license_request" ADD CONSTRAINT "license_request_renewal_plan_id_renewal_plan_id_fk" FOREIGN KEY ("renewal_plan_id") REFERENCES "public"."renewal_plan"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "license_request" ADD CONSTRAINT "license_request_renews_license_id_license_id_fk" FOREIGN KEY ("renews_license_id") REFERENCES "public"."license"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "license_request" ADD CONSTRAINT "license_request_renewal_reservation_id_renewal_reservation_id_fk" FOREIGN KEY ("renewal_reservation_id") REFERENCES "public"."renewal_reservation"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "license_request_open_renewal_uidx" ON "license_request" USING btree ("renews_license_id") WHERE "license_request"."status" = 'renewal_pending';--> statement-breakpoint
CREATE INDEX "license_request_renewal_due_idx" ON "license_request" USING btree ("renewal_next_attempt_at") WHERE "license_request"."status" = 'renewal_pending';--> statement-breakpoint
ALTER TABLE "license_request" ADD CONSTRAINT "license_request_auto_renew_opt_in" CHECK (not "license_request"."auto_renew_opt_in" or "license_request"."exclusive");--> statement-breakpoint
ALTER TABLE "license_request" ADD CONSTRAINT "license_request_origin_fields" CHECK (
    ("license_request"."origin" = 'checkout') = ("license_request"."renewal_plan_id" is null)
    and ("license_request"."origin" = 'checkout') = ("license_request"."renews_license_id" is null)
    and ("license_request"."origin" = 'checkout' or "license_request"."exclusive")
    and ("license_request"."origin" = 'checkout') = ("license_request"."status" not in ('renewal_pending','renewal_canceled','renewal_failed'))
    and ("license_request"."origin" = 'checkout' or "license_request"."status" in ('renewal_pending','renewal_canceled','renewal_failed','approved')));--> statement-breakpoint
ALTER TABLE "email_log" ADD CONSTRAINT "email_log_entity_type" CHECK ("email_log"."entity_type" in ('user','license_request','license','social_account','renewal_plan','renewal_price_proposal','renewal_reservation'));