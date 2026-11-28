// src/db/schema/relations.ts  (drizzle-orm 0.45 relations v1 API)
import { relations } from "drizzle-orm";
import { user } from "./auth";
import { creatorProfile, rateCard, rateOption } from "./creator";
import {
  downloadEvent,
  license,
  licenseRequest,
  moneyMovement,
} from "./licensing";
import { auditEvent, stripeEvent } from "./ops";
import {
  renewalConsent,
  renewalPlan,
  renewalPriceProposal,
  renewalReservation,
} from "./renewals";
import { socialAccount, socialPost } from "./social";
import { video, videoPosting } from "./video";
// Two tables linked by more than one FK name every relation between them with the same relationName on both sides
// (drizzle 0.45 relations v1): license_request ↔ license, license_request ↔ renewal_plan, license ↔ renewal_plan,
// license_request ↔ renewal_reservation, and license ↔ license (renews_license_id). Every one() has its fields and
// references: in drizzle 0.45 a one() with only a relationName crashes drizzle() at startup (P03 Decisions), so the
// reverse one-to-ones (a request's license, the plan a request started) name the referenced column; their inferred
// type reads non-null, though a request may have neither.

export const creatorProfileRelations = relations(
  creatorProfile,
  ({ one, many }) => ({
    user: one(user, { fields: [creatorProfile.userId], references: [user.id] }),
    rateCard: one(rateCard),
    socialAccounts: many(socialAccount),
    videos: many(video),
    licenseRequests: many(licenseRequest),
    licenses: many(license),
    renewalPlans: many(renewalPlan),
  }),
);
export const rateCardRelations = relations(rateCard, ({ one, many }) => ({
  creator: one(creatorProfile, {
    fields: [rateCard.creatorId],
    references: [creatorProfile.id],
  }),
  options: many(rateOption),
}));
export const rateOptionRelations = relations(rateOption, ({ one }) => ({
  rateCard: one(rateCard, {
    fields: [rateOption.rateCardId],
    references: [rateCard.id],
  }),
}));
export const socialAccountRelations = relations(
  socialAccount,
  ({ one, many }) => ({
    creator: one(creatorProfile, {
      fields: [socialAccount.creatorId],
      references: [creatorProfile.id],
    }),
    posts: many(socialPost),
    postings: many(videoPosting),
  }),
);
export const socialPostRelations = relations(socialPost, ({ one, many }) => ({
  account: one(socialAccount, {
    fields: [socialPost.socialAccountId],
    references: [socialAccount.id],
  }),
  postings: many(videoPosting),
}));
export const videoRelations = relations(video, ({ one, many }) => ({
  creator: one(creatorProfile, {
    fields: [video.creatorId],
    references: [creatorProfile.id],
  }),
  postings: many(videoPosting),
  requests: many(licenseRequest),
  licenses: many(license),
  renewalPlans: many(renewalPlan),
  renewalReservations: many(renewalReservation),
}));
export const videoPostingRelations = relations(videoPosting, ({ one }) => ({
  video: one(video, { fields: [videoPosting.videoId], references: [video.id] }),
  socialAccount: one(socialAccount, {
    fields: [videoPosting.socialAccountId],
    references: [socialAccount.id],
  }),
  socialPost: one(socialPost, {
    fields: [videoPosting.socialPostId],
    references: [socialPost.id],
  }),
}));
export const licenseRequestRelations = relations(
  licenseRequest,
  ({ one, many }) => ({
    video: one(video, {
      fields: [licenseRequest.videoId],
      references: [video.id],
    }),
    creator: one(creatorProfile, {
      fields: [licenseRequest.creatorId],
      references: [creatorProfile.id],
    }),
    license: one(license, {
      fields: [licenseRequest.id],
      references: [license.licenseRequestId],
      relationName: "license_request_license",
    }),
    moneyMovements: many(moneyMovement),
    stripeEvents: many(stripeEvent),
    renewalPlan: one(renewalPlan, {
      fields: [licenseRequest.renewalPlanId],
      references: [renewalPlan.id],
      relationName: "request_renewal_plan",
    }),
    startedPlan: one(renewalPlan, {
      fields: [licenseRequest.id],
      references: [renewalPlan.firstLicenseRequestId],
      relationName: "plan_first_request",
    }),
    renewsLicense: one(license, {
      fields: [licenseRequest.renewsLicenseId],
      references: [license.id],
      relationName: "request_renews_license",
    }),
    reservation: one(renewalReservation, {
      fields: [licenseRequest.renewalReservationId],
      references: [renewalReservation.id],
      relationName: "request_reservation",
    }),
    reservationsConverted: many(renewalReservation, {
      relationName: "reservation_converted_request",
    }),
    consents: many(renewalConsent),
  }),
);
export const licenseRelations = relations(license, ({ one, many }) => ({
  request: one(licenseRequest, {
    fields: [license.licenseRequestId],
    references: [licenseRequest.id],
    relationName: "license_request_license",
  }),
  video: one(video, { fields: [license.videoId], references: [video.id] }),
  creator: one(creatorProfile, {
    fields: [license.creatorId],
    references: [creatorProfile.id],
  }),
  revokedBy: one(user, {
    fields: [license.revokedByUserId],
    references: [user.id],
  }),
  downloads: many(downloadEvent),
  renewalPlan: one(renewalPlan, {
    fields: [license.renewalPlanId],
    references: [renewalPlan.id],
    relationName: "license_renewal_plan",
  }),
  currentInPlan: many(renewalPlan, { relationName: "plan_current_license" }),
  previousTerm: one(license, {
    fields: [license.renewsLicenseId],
    references: [license.id],
    relationName: "license_renews_license",
  }),
  nextTerms: many(license, { relationName: "license_renews_license" }),
  renewalRequests: many(licenseRequest, {
    relationName: "request_renews_license",
  }),
  priceProposals: many(renewalPriceProposal),
  reservations: many(renewalReservation),
}));
export const renewalPlanRelations = relations(renewalPlan, ({ one, many }) => ({
  video: one(video, { fields: [renewalPlan.videoId], references: [video.id] }),
  creator: one(creatorProfile, {
    fields: [renewalPlan.creatorId],
    references: [creatorProfile.id],
  }),
  firstRequest: one(licenseRequest, {
    fields: [renewalPlan.firstLicenseRequestId],
    references: [licenseRequest.id],
    relationName: "plan_first_request",
  }),
  currentLicense: one(license, {
    fields: [renewalPlan.currentLicenseId],
    references: [license.id],
    relationName: "plan_current_license",
  }),
  terms: many(license, { relationName: "license_renewal_plan" }),
  renewalRequests: many(licenseRequest, {
    relationName: "request_renewal_plan",
  }),
  consents: many(renewalConsent),
  priceProposals: many(renewalPriceProposal),
  reservations: many(renewalReservation),
}));
export const renewalConsentRelations = relations(renewalConsent, ({ one }) => ({
  plan: one(renewalPlan, {
    fields: [renewalConsent.renewalPlanId],
    references: [renewalPlan.id],
  }),
  licenseRequest: one(licenseRequest, {
    fields: [renewalConsent.licenseRequestId],
    references: [licenseRequest.id],
  }),
  proposal: one(renewalPriceProposal, {
    fields: [renewalConsent.renewalPriceProposalId],
    references: [renewalPriceProposal.id],
  }),
}));
export const renewalPriceProposalRelations = relations(
  renewalPriceProposal,
  ({ one, many }) => ({
    plan: one(renewalPlan, {
      fields: [renewalPriceProposal.renewalPlanId],
      references: [renewalPlan.id],
    }),
    creator: one(creatorProfile, {
      fields: [renewalPriceProposal.creatorId],
      references: [creatorProfile.id],
    }),
    license: one(license, {
      fields: [renewalPriceProposal.licenseId],
      references: [license.id],
    }),
    consents: many(renewalConsent),
  }),
);
export const renewalReservationRelations = relations(
  renewalReservation,
  ({ one, many }) => ({
    plan: one(renewalPlan, {
      fields: [renewalReservation.renewalPlanId],
      references: [renewalPlan.id],
    }),
    video: one(video, {
      fields: [renewalReservation.videoId],
      references: [video.id],
    }),
    endedLicense: one(license, {
      fields: [renewalReservation.endedLicenseId],
      references: [license.id],
    }),
    convertedRequest: one(licenseRequest, {
      fields: [renewalReservation.convertedLicenseRequestId],
      references: [licenseRequest.id],
      relationName: "reservation_converted_request",
    }),
    purchaseRequests: many(licenseRequest, {
      relationName: "request_reservation",
    }),
  }),
);
export const moneyMovementRelations = relations(moneyMovement, ({ one }) => ({
  licenseRequest: one(licenseRequest, {
    fields: [moneyMovement.licenseRequestId],
    references: [licenseRequest.id],
  }),
}));
export const downloadEventRelations = relations(downloadEvent, ({ one }) => ({
  license: one(license, {
    fields: [downloadEvent.licenseId],
    references: [license.id],
  }),
}));
export const stripeEventRelations = relations(stripeEvent, ({ one }) => ({
  licenseRequest: one(licenseRequest, {
    fields: [stripeEvent.licenseRequestId],
    references: [licenseRequest.id],
  }),
}));
export const auditEventRelations = relations(auditEvent, ({ one }) => ({
  actor: one(user, { fields: [auditEvent.actorUserId], references: [user.id] }),
}));
