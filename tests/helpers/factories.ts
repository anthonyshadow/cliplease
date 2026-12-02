// Integration factories (P03): each inserts one valid row that satisfies every CORE CHECK, NOT NULL and FK, then
// applies `overrides` last. Unique columns get random values, because rows build up across the tests of one file
// (resetDb runs once per file). Later prompts reuse these, and read a video back with videoRow.
import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { PgInsertValue, PgTable } from "drizzle-orm/pg-core";
import { db } from "../../src/db/client";
import {
  creatorProfile,
  license,
  licenseRequest,
  moneyMovement,
  rateCard,
  rateOption,
  renewalConsent,
  renewalPlan,
  renewalPriceProposal,
  renewalReservation,
  socialAccount,
  socialPost,
  user,
  video,
  videoPosting,
} from "../../src/db/schema";
import type {
  CreatorProfile,
  License,
  LicenseRequest,
  MoneyMovement,
  NewCreatorProfile,
  NewLicense,
  NewLicenseRequest,
  NewMoneyMovement,
  NewRenewalConsent,
  NewRenewalPlan,
  NewRenewalPriceProposal,
  NewRenewalReservation,
  NewSocialAccount,
  NewSocialPostRow,
  NewVideo,
  NewVideoPosting,
  RateCard,
  RenewalConsent,
  RenewalPlan,
  RenewalPriceProposal,
  RenewalReservation,
  SocialAccount,
  SocialPostRow,
  User,
  Video,
  VideoPosting,
} from "../../src/db/schema/types";
import {
  EXCLUSIVE_TERM_KEYS,
  isOneOf,
  type RateOptionKey,
} from "../../src/lib/domain/values";
import { LICENSE_V1_VERSION } from "../../src/lib/legal/license-v1-summary";
import { CHECKOUT_HOLD_MINUTES } from "../../src/lib/licensing/checkout-hold";
import { computeEndsAt } from "../../src/lib/licensing/ends-at";
import type { LicenseSnapshotV1 } from "../../src/lib/licensing/snapshot";
import {
  DEFAULT_EXCLUSIVE_MULTIPLIER_BPS,
  defaultRateOptions,
} from "../../src/lib/pricing/presets";
import {
  RENEWAL_PRICE_NOTICE_DAYS,
  RENEWAL_RESERVATION_DAYS,
  RENEWAL_TERMS_VERSION,
} from "../../src/lib/renewals/constants";
import { renewalChargeSlot } from "../../src/lib/renewals/schedule";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../../src/lib/time";
import type { AdminActor } from "../../src/server/auth/actor";
import { generateLicenseCode } from "../../src/server/codes/license-code";
import { FAKE_CARD } from "../../src/server/payments/fake-card";

/** Random lowercase hex, for unique test values. */
export const randomHex = (bytes: number) => randomBytes(bytes).toString("hex");

/** A free, valid handle for one test (rows build up across a file). */
export const uniqueTestHandle = () => `t.${randomHex(4)}`;

/** The Instagram reel URL insertVideoPosting builds for a link key. */
export const instagramReelUrl = (linkKey: string) =>
  `https://www.instagram.com/reel/${linkKey}/`;

const TEST_CREATOR_NAME = "Test Creator";
const TEST_VIDEO_TITLE = "Test video";
// Every test request and its license snapshot: organic social, 30 days, one country (Canada).
const TEST_SCOPE = {
  useKey: "organic_social",
  termKey: "d30",
  territoryKey: "country",
  territoryCode: "CA",
} as const;

/** Inserts one row and returns it; pass `tx` inside a transaction. */
async function insertOne<T extends PgTable>(
  table: T,
  values: PgInsertValue<T>,
  executor: Pick<typeof db, "insert"> = db,
): Promise<T["$inferSelect"]> {
  const [row] = await executor.insert(table).values(values).returning();
  if (row === undefined) throw new Error("insert returned no row");
  return row;
}

export async function insertUser(
  overrides: Partial<typeof user.$inferInsert> = {},
): Promise<User> {
  const id = overrides.id ?? randomUUID();
  return insertOne(user, {
    id,
    name: "Test User",
    email: `user-${id}@example.com`,
    emailVerified: true,
    ...overrides,
  });
}

/**
 * An admin actor on a real user row (license.revoked_by_user_id and audit_event.actor_user_id reference it), as
 * requireAdmin's user builds it.
 */
export async function newAdmin(): Promise<AdminActor> {
  const row = await insertUser({ role: "admin" });
  return { kind: "admin", userId: row.id };
}

/**
 * A creator profile and nothing else (no rate card, accounts or videos). It inserts its user unless `userId` is given.
 * time_zone ('UTC') and payout_currency ('cad') come from the database defaults.
 */
export async function insertCreator(
  overrides: Partial<NewCreatorProfile> = {},
): Promise<CreatorProfile> {
  const userId = overrides.userId ?? (await insertUser()).id;
  return insertOne(creatorProfile, {
    userId,
    handle: `c${randomHex(6)}`,
    displayName: TEST_CREATOR_NAME,
    ageConfirmedAt: new Date(),
    ...overrides,
  });
}

/** onboarding's default rate card (CA$150, every option on), with the `off` options switched off. */
export async function insertRateCard(
  creator: Pick<CreatorProfile, "id">,
  off: readonly RateOptionKey[] = [],
): Promise<void> {
  const card = await insertOne(rateCard, { creatorId: creator.id });
  await db.insert(rateOption).values(
    defaultRateOptions().map((o) => ({
      ...o,
      rateCardId: card.id,
      enabled: !off.includes(o.optionKey),
    })),
  );
}

/** A connected account with a sealed-looking access token (tests never encrypt; P06 owns the cipher). */
export async function insertSocialAccount(
  creator: Pick<CreatorProfile, "id">,
  overrides: Partial<NewSocialAccount> = {},
): Promise<SocialAccount> {
  return insertOne(socialAccount, {
    creatorId: creator.id,
    provider: "mock",
    providerAccountId: `acct-${randomHex(6)}`,
    username: `user${randomHex(3)}`,
    accessTokenEnc: "v1.test.iv.tag.access",
    ...overrides,
  });
}

/** A post of `account`; link_key is the provider post id unless given. */
export async function insertSocialPost(
  account: SocialAccount,
  overrides: Partial<NewSocialPostRow> = {},
): Promise<SocialPostRow> {
  const providerPostId = overrides.providerPostId ?? `post${randomHex(6)}`;
  return insertOne(socialPost, {
    socialAccountId: account.id,
    creatorId: account.creatorId,
    provider: account.provider,
    providerPostId,
    mediaType: "video",
    permalink: `https://example.com/mock/${providerPostId}`,
    linkKey: providerPostId,
    postedAt: new Date(),
    fetchedAt: new Date(),
    ...overrides,
  });
}

const draftVideo = (creatorId: string) =>
  ({
    creatorId,
    slug: `video-${randomHex(4)}`,
    title: TEST_VIDEO_TITLE,
  }) satisfies Partial<NewVideo>;

/** A draft upload: self-attested, no postings. */
export async function insertUploadVideo(
  creator: Pick<CreatorProfile, "id">,
  overrides: Partial<NewVideo> = {},
): Promise<Video> {
  return insertOne(video, {
    ...draftVideo(creator.id),
    source: "upload",
    ownership: "self_attested",
    ...overrides,
  });
}

/**
 * A draft Library video (verified owner) and its one source posting: verified, position 0, pointing at `post` and
 * `account`. Both rows are written in one transaction.
 */
export async function insertLibraryVideo(
  account: SocialAccount,
  post: SocialPostRow,
  overrides: {
    video?: Partial<NewVideo>;
    posting?: Partial<NewVideoPosting>;
  } = {},
): Promise<{ video: Video; posting: VideoPosting }> {
  return db.transaction(async (tx) => {
    const row = await insertOne(
      video,
      {
        ...draftVideo(post.creatorId),
        source: "library",
        ownership: "verified_owner",
        ...overrides.video,
      },
      tx,
    );
    const posting = await insertOne(
      videoPosting,
      {
        videoId: row.id,
        creatorId: row.creatorId,
        platform: post.provider,
        url: post.permalink,
        linkKey: post.linkKey,
        verification: "verified",
        isSource: true,
        socialAccountId: account.id,
        socialPostId: post.id,
        verifiedUsername: `@${account.username ?? "test"}`,
        verifiedAccountLinkedAt: account.connectedAt,
        verifiedAt: new Date(),
        position: 0,
        ...overrides.posting,
      },
      tx,
    );
    return { video: row, posting };
  });
}

/** Just the columns `video_original_ready` asks for (the upload itself is P10's). */
const readyOriginal = (v: Pick<Video, "id" | "creatorId">) =>
  ({
    originalStatus: "ready",
    originalObjectKey: `originals/${v.creatorId}/${v.id}.mp4`,
    originalBytes: 1_048_576,
    originalMime: "video/mp4",
  }) satisfies Partial<NewVideo>;

/** Marks `v`'s original ready (readyOriginal): for the steps after the File step. */
export async function markOriginalReady(
  v: Pick<Video, "id" | "creatorId">,
): Promise<void> {
  await db.update(video).set(readyOriginal(v)).where(eq(video.id, v.id));
}

/**
 * Every Make licensable step done on `v`, as the columns `video_published_requirements` checks: a ready original, a
 * cover, the postings saved and the rights answered (no music, no people); then `extra`.
 */
export async function completeSteps(
  v: Pick<Video, "id" | "creatorId">,
  extra: Partial<NewVideo> = {},
): Promise<Video> {
  const [row] = await db
    .update(video)
    .set({
      ...readyOriginal(v),
      posterObjectKey: `posters/${v.creatorId}/${v.id}.jpg`,
      posterOrigin: "frame_capture",
      rightsAttestedAt: new Date(),
      attestationVersion: "v1",
      containsMusic: false,
      identifiablePeople: false,
      postingsConfirmedAt: new Date(),
      ...extra,
    })
    .where(eq(video.id, v.id))
    .returning();
  if (!row) throw new Error("no video");
  return row;
}

/** Publishes `draft`: every step done (completeSteps), then `published` now; then `extra`. */
export const publishVideo = (
  draft: Pick<Video, "id" | "creatorId">,
  extra: Partial<NewVideo> = {},
): Promise<Video> =>
  completeSteps(draft, {
    status: "published",
    publishedAt: new Date(),
    ...extra,
  });

/** The video's row as stored, failing the setup when there is none. */
export async function videoRow(id: string): Promise<Video> {
  const [row] = await db.select().from(video).where(eq(video.id, id));
  if (!row) throw new Error("no video");
  return row;
}

/** The renewal plan's row as stored, failing the test when there is none. */
export async function planRow(id: string): Promise<RenewalPlan> {
  const [row] = await db
    .select()
    .from(renewalPlan)
    .where(eq(renewalPlan.id, id));
  if (!row) throw new Error("no plan");
  return row;
}

/** The license request's row as stored, failing the test when there is none. */
export async function requestRow(id: string): Promise<LicenseRequest> {
  const [row] = await db
    .select()
    .from(licenseRequest)
    .where(eq(licenseRequest.id, id));
  if (!row) throw new Error("no request");
  return row;
}

/** The creator's rate card row as stored, failing the setup when there is none. */
export async function rateCardRow(creatorId: string): Promise<RateCard> {
  const [row] = await db
    .select()
    .from(rateCard)
    .where(eq(rateCard.creatorId, creatorId));
  if (!row) throw new Error("no rate card");
  return row;
}

/**
 * An unverified Instagram posting ('not_found') at the video's next free position, with a random link. Set `url` and
 * `linkKey` together (video_posting_link_key), or both to null with `unverifiedReason: "no_link"`. The position is
 * computed in the insert itself, so pass `position` when inserting several postings on one video at once.
 */
export async function insertVideoPosting(
  target: Pick<Video, "id" | "creatorId">,
  overrides: Partial<NewVideoPosting> = {},
): Promise<VideoPosting> {
  const linkKey = `k${randomHex(5)}`;
  return insertOne(videoPosting, {
    videoId: target.id,
    creatorId: target.creatorId,
    platform: "instagram",
    url: instagramReelUrl(linkKey),
    linkKey,
    verification: "unverified",
    unverifiedReason: "not_found",
    position: sql`(select coalesce(max(${videoPosting.position}), -1) + 1 from ${videoPosting} where ${videoPosting.videoId} = ${target.id})`,
    ...overrides,
  });
}

/**
 * A checkout_pending request for `target` in its creator's payout currency (read in the insert itself): CA$150.00 +
 * CA$15.00 = CA$165.00, fee floor CA$2.00. The total is price + fee unless `amountTotalCents` is given.
 */
export async function insertLicenseRequest(
  target: Pick<Video, "id" | "creatorId">,
  overrides: Partial<NewLicenseRequest> = {},
): Promise<LicenseRequest> {
  const licensePriceCents = overrides.licensePriceCents ?? 15000;
  const platformFeeCents = overrides.platformFeeCents ?? 1500;
  return insertOne(licenseRequest, {
    videoId: target.id,
    creatorId: target.creatorId,
    licenseeName: "Acme Studio",
    contactName: "Pat Buyer",
    buyerEmail: `buyer-${randomHex(4)}@example.com`,
    buyerTokenHash: randomHex(32),
    buyerTokenEnc: "v1.test.iv.tag.buyer",
    ...TEST_SCOPE,
    currency: sql`(select ${creatorProfile.payoutCurrency} from ${creatorProfile} where ${creatorProfile.id} = ${target.creatorId})`,
    basePriceCents: 15000,
    useMultiplierBps: 10000,
    termMultiplierBps: 10000,
    territoryMultiplierBps: 10000,
    platformFeeBps: 1000,
    platformFeeMinCents: 200,
    licensePriceCents,
    platformFeeCents,
    amountTotalCents: licensePriceCents + platformFeeCents,
    termsVersion: LICENSE_V1_VERSION,
    termsAcceptedAt: new Date(),
    approvalWindowHours: 72,
    checkoutSubmissionId: randomUUID(),
    checkoutExpiresAt: new Date(Date.now() + HOUR_MS),
    checkoutHoldUntil: new Date(Date.now() + CHECKOUT_HOLD_MINUTES * MINUTE_MS),
    ...overrides,
  });
}

/** A pending creator transfer of the license price, in the request's currency. */
export async function insertMoneyMovement(
  request: LicenseRequest,
  overrides: Partial<NewMoneyMovement> = {},
): Promise<MoneyMovement> {
  return insertOne(moneyMovement, {
    licenseRequestId: request.id,
    kind: "creator_transfer",
    currency: request.currency,
    amountCents: request.licensePriceCents,
    ...overrides,
  });
}

/** A minimal, typed v1 snapshot (self-attested, no postings). License issuing (P18) builds the real one. */
function testSnapshot(
  request: LicenseRequest,
  code: string,
  startsAt: Date,
  endsAt: Date | null,
): LicenseSnapshotV1 {
  return {
    v: 1,
    termsVersion: LICENSE_V1_VERSION,
    code,
    issuedAt: startsAt.toISOString(),
    startsAt: startsAt.toISOString(),
    endsAt: endsAt?.toISOString() ?? null,
    licensee: { name: request.licenseeName },
    creator: { handle: "test", displayName: TEST_CREATOR_NAME },
    ownership: { kind: "self_attested" },
    postings: [],
    video: {
      id: request.videoId,
      title: TEST_VIDEO_TITLE,
      durationMs: null,
      width: null,
      height: null,
    },
    scope: {
      useKey: TEST_SCOPE.useKey,
      useLabel: "Organic social",
      termKey: TEST_SCOPE.termKey,
      termLabel: "30 days",
      territoryKey: TEST_SCOPE.territoryKey,
      territoryLabel: "One country",
      territoryDetail: "Canada",
    },
    exclusions: { music: false, people: false },
    creditLine: "Video: @test",
    amounts: {
      licensePriceCents: request.licensePriceCents,
      platformFeeCents: request.platformFeeCents,
      amountTotalCents: request.amountTotalCents,
      currency: request.currency,
    },
    exclusive: false,
    renewalOfCode: null,
  };
}

/**
 * A license for `request` (30 days from now unless `startsAt` / `endsAt` are given), with a random CL- code. The
 * snapshot follows the code and dates; its scope, creator and ownership are placeholders, so pass `snapshot` when a
 * test reads them. Pass `executor` to write it inside a transaction.
 */
export async function insertLicense(
  request: LicenseRequest,
  overrides: Partial<NewLicense> = {},
  executor: Pick<typeof db, "insert"> = db,
): Promise<License> {
  const code = overrides.code ?? generateLicenseCode();
  const startsAt = overrides.startsAt ?? new Date();
  const endsAt =
    overrides.endsAt === undefined
      ? new Date(startsAt.getTime() + 30 * DAY_MS)
      : overrides.endsAt;
  return insertOne(
    license,
    {
      licenseRequestId: request.id,
      videoId: request.videoId,
      creatorId: request.creatorId,
      code,
      termsVersion: request.termsVersion,
      startsAt,
      endsAt,
      snapshot: testSnapshot(request, code, startsAt, endsAt),
      originalObjectKey: `originals/${request.creatorId}/${request.videoId}.mp4`,
      originalBytes: 1_048_576,
      originalMime: "video/mp4",
      ...overrides,
    },
    executor,
  );
}

// Renewal chains (P22b; 03 §3.7b; 07 D116, D133). Each default also satisfies the four renewal [H1] CHECKs P31a adds:
// a plan's ended_at only when ended, an auto renewal row's renewal_due_at, a `cus_fake_` customer id when one is set,
// and a proposal's responded_at / applied_at with its status.

/** An exclusive term's end, as issueLicense computes it (computeEndsAt; an exclusive term always ends, I35). */
function exclusiveEnd(startsAt: Date, termKey: string): Date {
  const endsAt = isOneOf(EXCLUSIVE_TERM_KEYS, termKey)
    ? computeEndsAt(startsAt, termKey)
    : null;
  if (!endsAt) throw new Error(`not an exclusive term: ${termKey}`);
  return endsAt;
}

/** The 1-year worked example's agreed price, exclusive at ×3.00: CA$4,725.00 + CA$472.50 = CA$5,197.50. */
export const RENEWAL_AMOUNTS = {
  licensePriceCents: 472_500,
  platformFeeCents: 47_250,
  amountTotalCents: 519_750,
} as const;

/**
 * An approved exclusive checkout request on `target` (1 year unless `termKey` says otherwise) and its license running
 * from `startsAt` (now) for that term, both inserted directly: a chain's first term, with no plan yet.
 */
export async function insertExclusiveTerm(
  target: Pick<Video, "id" | "creatorId">,
  {
    termKey = "y1",
    startsAt = new Date(),
    endsAt,
  }: { termKey?: "d30" | "m6" | "y1"; startsAt?: Date; endsAt?: Date } = {},
): Promise<{ request: LicenseRequest; license: License }> {
  const request = await insertLicenseRequest(target, {
    status: "approved",
    termKey,
    exclusive: true,
    exclusiveMultiplierBps: DEFAULT_EXCLUSIVE_MULTIPLIER_BPS,
    ...RENEWAL_AMOUNTS,
  });
  const term = await insertLicense(request, {
    exclusive: true,
    startsAt,
    endsAt: endsAt ?? exclusiveEnd(startsAt, termKey),
  });
  return { request, license: term };
}

/**
 * The renewal plan `firstRequest` started, current at `currentLicense`: active, auto-renewal off, the agreed price
 * RENEWAL_AMOUNTS at a 10 % fee with the CA$2.00 floor, in the request's currency and to its buyer. Links the license
 * to it, as T5 does.
 */
export async function insertRenewalPlan(
  firstRequest: LicenseRequest,
  currentLicense: License,
  overrides: Partial<NewRenewalPlan> = {},
): Promise<RenewalPlan> {
  const plan = await insertOne(renewalPlan, {
    creatorId: firstRequest.creatorId,
    videoId: firstRequest.videoId,
    firstLicenseRequestId: firstRequest.id,
    currentLicenseId: currentLicense.id,
    currency: firstRequest.currency,
    buyerEmail: firstRequest.buyerEmail,
    renewalLicensePriceCents: RENEWAL_AMOUNTS.licensePriceCents,
    renewalPlatformFeeCents: RENEWAL_AMOUNTS.platformFeeCents,
    renewalAmountTotalCents: RENEWAL_AMOUNTS.amountTotalCents,
    renewalPlatformFeeBps: firstRequest.platformFeeBps,
    renewalPlatformFeeMinCents: firstRequest.platformFeeMinCents,
    ...overrides,
  });
  await db
    .update(license)
    .set({ renewalPlanId: plan.id })
    .where(eq(license.id, currentLicense.id));
  return plan;
}

/** A chain's first term with its plan: insertExclusiveTerm, then insertRenewalPlan. */
export async function insertRenewalChain(
  target: Pick<Video, "id" | "creatorId">,
  term: Parameters<typeof insertExclusiveTerm>[1] = {},
  overrides: Partial<NewRenewalPlan> = {},
): Promise<{ request: LicenseRequest; license: License; plan: RenewalPlan }> {
  const first = await insertExclusiveTerm(target, term);
  const plan = await insertRenewalPlan(first.request, first.license, overrides);
  return {
    ...first,
    license: { ...first.license, renewalPlanId: plan.id },
    plan,
  };
}

/**
 * Gives `chain`'s plan the fake driver's saved card, as its opt-in would have: the Customer `cus_fake_<first request>`,
 * the card `pm_fake_<first request>`, a Visa ending 4242 that expires 12/2030.
 */
export async function saveFakeCard(chain: {
  request: LicenseRequest;
  plan: RenewalPlan;
}): Promise<void> {
  const first = chain.request.id;
  await db
    .update(renewalPlan)
    .set({
      stripeCustomerId: `cus_fake_${first}`,
      stripePaymentMethodId: `pm_fake_${first}`,
      cardBrand: FAKE_CARD.brand,
      cardLast4: FAKE_CARD.last4,
      cardExpMonth: FAKE_CARD.expMonth,
      cardExpYear: FAKE_CARD.expYear,
    })
    .where(eq(renewalPlan.id, chain.plan.id));
}

/**
 * The automatic renewal row of `renews` (a term of `plan`'s chain): renewal_pending at the plan's price, the first
 * request's scope and buyer, its deadline (expires_at, checkout_expires_at and checkout_hold_until) at the term's end
 * and its charge at renewalChargeSlot of it, no attempt yet. A manual_renewal override has no charge time.
 */
export async function insertRenewalRequest(
  chain: { request: LicenseRequest; plan: RenewalPlan },
  renews: License,
  overrides: Partial<NewLicenseRequest> = {},
): Promise<LicenseRequest> {
  const { request: first, plan } = chain;
  if (!renews.endsAt) throw new Error("a renewed term always ends");
  const manual = overrides.origin === "manual_renewal";
  const slot = manual ? null : renewalChargeSlot(renews.endsAt);
  return insertLicenseRequest(
    { id: first.videoId, creatorId: first.creatorId },
    {
      origin: "auto_renewal",
      status: "renewal_pending",
      renewalPlanId: plan.id,
      renewsLicenseId: renews.id,
      useKey: first.useKey,
      termKey: first.termKey,
      territoryKey: first.territoryKey,
      territoryCode: first.territoryCode,
      exclusive: true,
      exclusiveMultiplierBps: first.exclusiveMultiplierBps,
      buyerEmail: first.buyerEmail,
      licensePriceCents: plan.renewalLicensePriceCents,
      platformFeeCents: plan.renewalPlatformFeeCents,
      expiresAt: renews.endsAt,
      checkoutExpiresAt: renews.endsAt,
      checkoutHoldUntil: renews.endsAt,
      renewalDueAt: slot,
      renewalNextAttemptAt: slot,
      ...overrides,
    },
  );
}

/**
 * The next term of `chain` after `previous`: a paid manual renewal row (approved) and its exclusive license, starting
 * at `previous`'s end for the chain's term (contiguous, I39), linked to the plan and to `previous`, and the plan's
 * current term (as T16 moves it), unless `current` is false (a test that moves it itself). `request` overrides the
 * renewal row (an automatic one, say).
 */
export async function insertNextTerm(
  chain: { request: LicenseRequest; plan: RenewalPlan },
  previous: License,
  {
    current = true,
    request: overrides = {},
  }: { current?: boolean; request?: Partial<NewLicenseRequest> } = {},
): Promise<{ request: LicenseRequest; license: License }> {
  if (!previous.endsAt) throw new Error("a renewed term always ends");
  const request = await insertRenewalRequest(chain, previous, {
    origin: "manual_renewal",
    status: "approved",
    approvedAt: new Date(),
    ...overrides,
  });
  const next = await insertLicense(request, {
    exclusive: true,
    renewalPlanId: chain.plan.id,
    renewsLicenseId: previous.id,
    startsAt: previous.endsAt,
    endsAt: exclusiveEnd(previous.endsAt, chain.request.termKey),
  });
  // T16 moves the chain's current term to the paid one.
  if (current) {
    await db
      .update(renewalPlan)
      .set({ currentLicenseId: next.id })
      .where(eq(renewalPlan.id, chain.plan.id));
  }
  return { request, license: next };
}

/** An auto_renew_on consent to `target` (a plan, a request or both) at RENEWAL_TERMS_VERSION, by a random user id. */
export async function insertRenewalConsent(
  overrides: Partial<NewRenewalConsent> = {},
): Promise<RenewalConsent> {
  return insertOne(renewalConsent, {
    kind: "auto_renew_on",
    textVersion: RENEWAL_TERMS_VERSION,
    currency: "cad",
    shownLicensePriceCents: RENEWAL_AMOUNTS.licensePriceCents,
    shownPlatformFeeCents: RENEWAL_AMOUNTS.platformFeeCents,
    shownAmountTotalCents: RENEWAL_AMOUNTS.amountTotalCents,
    userId: `user-${randomHex(6)}`,
    ...overrides,
  });
}

/**
 * A pending increase on `plan` during `licenseId`'s term, from the agreed license price to CA$5,197.50 (its own fee
 * snapshot CA$519.75, total CA$5,717.25), answerable for 30 days from now.
 */
export async function insertRenewalPriceProposal(
  plan: RenewalPlan,
  licenseId: string,
  overrides: Partial<NewRenewalPriceProposal> = {},
): Promise<RenewalPriceProposal> {
  const now = Date.now();
  return insertOne(renewalPriceProposal, {
    renewalPlanId: plan.id,
    creatorId: plan.creatorId,
    licenseId,
    currency: plan.currency,
    direction: "increase",
    oldLicensePriceCents: plan.renewalLicensePriceCents,
    newLicensePriceCents: 519_750,
    newPlatformFeeCents: 51_975,
    newAmountTotalCents: 571_725,
    platformFeeBps: plan.renewalPlatformFeeBps,
    platformFeeMinCents: plan.renewalPlatformFeeMinCents,
    insideLock: false,
    proposedAt: new Date(now),
    windowStartsAt: new Date(now),
    respondBy: new Date(now + RENEWAL_PRICE_NOTICE_DAYS * DAY_MS),
    ...overrides,
  });
}

/**
 * The active 30-day reservation of `plan`'s video after `ended` (a term with an end), at the agreed price, for a
 * failed payment.
 */
export async function insertRenewalReservation(
  plan: RenewalPlan,
  ended: License,
  overrides: Partial<NewRenewalReservation> = {},
): Promise<RenewalReservation> {
  if (!ended.endsAt) throw new Error("a reservation follows a term that ended");
  return insertOne(renewalReservation, {
    renewalPlanId: plan.id,
    videoId: plan.videoId,
    creatorId: plan.creatorId,
    endedLicenseId: ended.id,
    currency: plan.currency,
    reason: "payment_failed",
    startsAt: ended.endsAt,
    endsAt: new Date(
      ended.endsAt.getTime() + RENEWAL_RESERVATION_DAYS * DAY_MS,
    ),
    licensePriceCents: plan.renewalLicensePriceCents,
    platformFeeCents: plan.renewalPlatformFeeCents,
    amountTotalCents: plan.renewalAmountTotalCents,
    platformFeeBps: plan.renewalPlatformFeeBps,
    platformFeeMinCents: plan.renewalPlatformFeeMinCents,
    ...overrides,
  });
}
