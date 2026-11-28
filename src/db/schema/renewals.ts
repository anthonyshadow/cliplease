// src/db/schema/renewals.ts: CORE, migration 0005_renewals (P22b; 07 D116, D133, D138). The [H1] CHECKs
// renewal_plan_ended_fields and renewal_price_proposal_responded_fields ship with P31a.
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  foreignKey,
  index,
  inet,
  integer,
  pgTable,
  smallint,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, pk, tstz, updatedAt } from "./columns";
import { creatorProfile } from "./creator";
import {
  autoRenewOffReasonEnum,
  currencyEnum,
  renewalConsentKindEnum,
  renewalPlanStatusEnum,
  renewalPriceDirectionEnum,
  renewalProposalStatusEnum,
  renewalReservationReasonEnum,
  renewalReservationStatusEnum,
} from "./enums";
import { license, licenseRequest } from "./licensing"; // an import cycle with licensing.ts: every reference is lazy
import { video } from "./video";

// One per exclusive license chain (every exclusive first term, 07 D133). Inserted at T5 by createRenewalPlan
// (src/server/renewals/plan.ts); status, current_license_id and ended_at are written only by applyPlanTransition.
export const renewalPlan = pgTable(
  "renewal_plan",
  {
    id: pk(),
    creatorId: uuid("creator_id").notNull(), // denormalized (FK-checked): composite FK below
    videoId: uuid("video_id").notNull(),
    firstLicenseRequestId: uuid("first_license_request_id")
      .notNull()
      .references((): AnyPgColumn => licenseRequest.id, {
        onDelete: "restrict",
      }), // the checkout row that started the chain
    currentLicenseId: uuid("current_license_id")
      .notNull()
      .references((): AnyPgColumn => license.id, { onDelete: "restrict" }), // the latest paid term (T5; T16 moves it)
    currency: currencyEnum("currency").notNull(), // = the first request's (07 D115)
    buyerEmail: text("buyer_email").notNull(), // = the first request's buyer_email (lowercase); never selected by a creator query
    status: renewalPlanStatusEnum("status").notNull().default("active"),
    autoRenew: boolean("auto_renew").notNull().default(false), // true only with a recorded auto_renew_on consent (I36)
    autoRenewOffReason: autoRenewOffReasonEnum("auto_renew_off_reason"), // null while on, and when it was never on
    autoRenewChangedAt: tstz("auto_renew_changed_at"),
    // The agreed renewal price (total + breakdown): at T5 the first term's amounts
    renewalLicensePriceCents: integer("renewal_license_price_cents").notNull(),
    renewalPlatformFeeCents: integer("renewal_platform_fee_cents").notNull(),
    renewalAmountTotalCents: integer("renewal_amount_total_cents").notNull(),
    renewalPlatformFeeBps: integer("renewal_platform_fee_bps").notNull(),
    renewalPlatformFeeMinCents: integer(
      "renewal_platform_fee_min_cents",
    ).notNull(),
    // Saved card (07 D115): ids and display facts only; the card itself lives at Stripe
    stripeCustomerId: text("stripe_customer_id"),
    stripePaymentMethodId: text("stripe_payment_method_id"),
    cardBrand: text("card_brand"),
    cardLast4: text("card_last4"),
    cardExpMonth: smallint("card_exp_month"),
    cardExpYear: smallint("card_exp_year"),
    cardReconfirmRequiredAt: tstz("card_reconfirm_required_at"),
    endedAt: tstz("ended_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "renewal_plan_video_fk",
      columns: [t.videoId, t.creatorId],
      foreignColumns: [video.id, video.creatorId],
    }).onDelete("restrict"),
    uniqueIndex("renewal_plan_first_request_uidx").on(t.firstLicenseRequestId), // one chain per checkout
    uniqueIndex("renewal_plan_current_license_uidx").on(t.currentLicenseId), // a term is current in one chain
    index("renewal_plan_video_status_idx").on(t.videoId, t.status),
    index("renewal_plan_buyer_email_idx").on(t.buyerEmail),
    index("renewal_plan_customer_idx").on(t.stripeCustomerId),
    index("renewal_plan_payment_method_idx").on(t.stripePaymentMethodId),
    check(
      "renewal_plan_amounts",
      sql`${t.renewalAmountTotalCents} = ${t.renewalLicensePriceCents} + ${t.renewalPlatformFeeCents}
    and ${t.renewalAmountTotalCents} between 50 and 99999999 and ${t.renewalLicensePriceCents} >= 1000
    and ${t.renewalPlatformFeeBps} between 0 and 5000 and ${t.renewalPlatformFeeMinCents} between 0 and 10000`,
    ), // CORE · 0005_renewals
    check(
      "renewal_plan_off_reason",
      sql`not ${t.autoRenew} or ${t.autoRenewOffReason} is null`,
    ), // CORE · 0005_renewals
    check(
      "renewal_plan_card_fields",
      sql`${t.stripePaymentMethodId} is null or ${t.stripeCustomerId} is not null`,
    ), // CORE · 0005_renewals
  ],
);

// Append-only record of consent and answers (07 D114, D119, D121, D129, D137). Inserted by recordRenewalConsent (P22c on).
export const renewalConsent = pgTable(
  "renewal_consent",
  {
    id: pk(),
    renewalPlanId: uuid("renewal_plan_id").references(
      (): AnyPgColumn => renewalPlan.id,
      { onDelete: "restrict" },
    ), // null only between T1 and T5
    licenseRequestId: uuid("license_request_id").references(
      (): AnyPgColumn => licenseRequest.id,
      { onDelete: "restrict" },
    ), // the checkout or renewal row consented at
    renewalPriceProposalId: uuid("renewal_price_proposal_id").references(
      (): AnyPgColumn => renewalPriceProposal.id,
      { onDelete: "restrict" },
    ), // price_accepted / price_declined
    kind: renewalConsentKindEnum("kind").notNull(),
    textVersion: text("text_version").notNull(), // RENEWAL_TERMS_VERSION and the other text versions (src/lib/renewals/constants.ts)
    currency: currencyEnum("currency").notNull(),
    shownLicensePriceCents: integer("shown_license_price_cents"), // the amounts on screen; null for auto_renew_off
    shownPlatformFeeCents: integer("shown_platform_fee_cents"),
    shownAmountTotalCents: integer("shown_amount_total_cents"),
    shownRenewalDate: tstz("shown_renewal_date"),
    userId: text("user_id").notNull(), // the signed-in buyer's user id; no FK, so the evidence outlives an account
    ip: inet("ip"),
    userAgent: text("user_agent"),
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    cardLast4: text("card_last4"),
    createdAt: createdAt(),
  },
  (t) => [
    index("renewal_consent_plan_idx").on(t.renewalPlanId, t.createdAt),
    check(
      "renewal_consent_target",
      sql`${t.renewalPlanId} is not null or ${t.licenseRequestId} is not null`,
    ), // CORE · 0005_renewals
    check(
      "renewal_consent_text_version",
      sql`${t.textVersion} ~ '^[a-z-]+-v[0-9]+$'`,
    ), // CORE · 0005_renewals
  ],
);

// The creator's renewal price changes for one chain (07 D119, D138), written under the plan row lock (P22f on).
export const renewalPriceProposal = pgTable(
  "renewal_price_proposal",
  {
    id: pk(),
    renewalPlanId: uuid("renewal_plan_id")
      .notNull()
      .references((): AnyPgColumn => renewalPlan.id, { onDelete: "restrict" }),
    creatorId: uuid("creator_id")
      .notNull()
      .references(() => creatorProfile.id, { onDelete: "restrict" }),
    licenseId: uuid("license_id")
      .notNull()
      .references((): AnyPgColumn => license.id, { onDelete: "restrict" }), // the term during which it was proposed
    currency: currencyEnum("currency").notNull(),
    direction: renewalPriceDirectionEnum("direction").notNull(),
    oldLicensePriceCents: integer("old_license_price_cents").notNull(),
    newLicensePriceCents: integer("new_license_price_cents").notNull(),
    newPlatformFeeCents: integer("new_platform_fee_cents").notNull(),
    newAmountTotalCents: integer("new_amount_total_cents").notNull(),
    platformFeeBps: integer("platform_fee_bps").notNull(),
    platformFeeMinCents: integer("platform_fee_min_cents").notNull(),
    status: renewalProposalStatusEnum("status").notNull().default("pending"), // open: scheduled · pending · expired (07 D138)
    insideLock: boolean("inside_lock").notNull(),
    proposedAt: tstz("proposed_at").notNull(),
    windowStartsAt: tstz("window_starts_at"),
    respondBy: tstz("respond_by"),
    respondedAt: tstz("responded_at"),
    appliedAt: tstz("applied_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("renewal_price_proposal_open_uidx")
      .on(t.renewalPlanId)
      .where(sql`${t.status} in ('scheduled','pending','expired')`), // one open proposal per plan (07 D138)
    index("renewal_price_proposal_due_idx")
      .on(t.respondBy)
      .where(sql`${t.status} = 'pending'`),
    check(
      "renewal_price_proposal_amounts",
      sql`${t.newAmountTotalCents} = ${t.newLicensePriceCents} + ${t.newPlatformFeeCents}
    and ${t.newAmountTotalCents} <= 99999999 and ${t.newLicensePriceCents} >= 1000`,
    ), // CORE · 0005_renewals
    check(
      "renewal_price_proposal_direction",
      sql`${t.newLicensePriceCents} <> ${t.oldLicensePriceCents}
    and (${t.direction} = 'increase') = (${t.newLicensePriceCents} > ${t.oldLicensePriceCents})`,
    ), // CORE · 0005_renewals
    check(
      "renewal_price_proposal_window",
      sql`${t.status} not in ('pending','expired')
    or (${t.windowStartsAt} is not null and ${t.respondBy} > ${t.windowStartsAt})`,
    ), // CORE · 0005_renewals · 07 D138
  ],
);

// The 30-day renewal reservation (07 D122), written by src/server/renewals/reservation.ts (P22g on).
export const renewalReservation = pgTable(
  "renewal_reservation",
  {
    id: pk(),
    renewalPlanId: uuid("renewal_plan_id")
      .notNull()
      .references((): AnyPgColumn => renewalPlan.id, { onDelete: "restrict" }),
    videoId: uuid("video_id").notNull(),
    creatorId: uuid("creator_id").notNull(), // denormalized (FK-checked): composite FK below
    endedLicenseId: uuid("ended_license_id")
      .notNull()
      .references((): AnyPgColumn => license.id, { onDelete: "restrict" }), // the term that ended without renewal
    currency: currencyEnum("currency").notNull(),
    reason: renewalReservationReasonEnum("reason").notNull(),
    status: renewalReservationStatusEnum("status").notNull().default("active"),
    startsAt: tstz("starts_at").notNull(), // = the ended term's ends_at
    endsAt: tstz("ends_at").notNull(), // = starts_at + RENEWAL_RESERVATION_DAYS
    licensePriceCents: integer("license_price_cents").notNull(),
    platformFeeCents: integer("platform_fee_cents").notNull(),
    amountTotalCents: integer("amount_total_cents").notNull(),
    platformFeeBps: integer("platform_fee_bps").notNull(),
    platformFeeMinCents: integer("platform_fee_min_cents").notNull(),
    convertedLicenseRequestId: uuid("converted_license_request_id").references(
      (): AnyPgColumn => licenseRequest.id,
      { onDelete: "restrict" },
    ), // the paid manual_renewal row (T16)
    closedAt: tstz("closed_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "renewal_reservation_video_fk",
      columns: [t.videoId, t.creatorId],
      foreignColumns: [video.id, video.creatorId],
    }).onDelete("restrict"),
    uniqueIndex("renewal_reservation_video_active_uidx")
      .on(t.videoId)
      .where(sql`${t.status} = 'active'`), // one active reservation per video (I38)
    index("renewal_reservation_due_idx")
      .on(t.endsAt)
      .where(sql`${t.status} = 'active'`),
    check("renewal_reservation_window", sql`${t.endsAt} > ${t.startsAt}`), // CORE · 0005_renewals
    check(
      "renewal_reservation_amounts",
      sql`${t.amountTotalCents} = ${t.licensePriceCents} + ${t.platformFeeCents}
    and ${t.amountTotalCents} between 50 and 99999999 and ${t.licensePriceCents} >= 1000
    and ${t.platformFeeBps} between 0 and 5000 and ${t.platformFeeMinCents} between 0 and 10000`,
    ), // CORE · 0005_renewals
    check(
      "renewal_reservation_converted_fields",
      sql`(${t.status} = 'converted') = (${t.convertedLicenseRequestId} is not null)`,
    ), // CORE · 0005_renewals
  ],
);
