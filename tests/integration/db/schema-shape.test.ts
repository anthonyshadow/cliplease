import { sql } from "drizzle-orm";
import { isPgEnum } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { db } from "../../../src/db/client";
import * as schema from "../../../src/db/schema";

// 0000_init (P03) 19 tables and 27 pgEnums, 0005_renewals (P22b) 4 tables and 8 pgEnums; CORE CHECKs: 0000_init 56 +
// 0002_exclusive_licenses 3 + 0004_buyer_licenses 1 + 0005_renewals 13 (07 D60, D105, D116).
const TABLES = [
  "user",
  "session",
  "account",
  "verification",
  "rate_limit",
  "creator_profile",
  "rate_card",
  "rate_option",
  "social_account",
  "social_post",
  "video",
  "video_posting",
  "license_request",
  "license",
  "money_movement",
  "download_event",
  "stripe_event",
  "email_log",
  "audit_event",
  "renewal_plan",
  "renewal_consent",
  "renewal_price_proposal",
  "renewal_reservation",
];

const CORE_CHECKS = [
  "creator_profile_handle_format",
  "creator_profile_display_name_len",
  "creator_profile_approval_window",
  "creator_profile_payouts_needs_account",
  "creator_profile_time_zone_len",
  "rate_card_base_price_range",
  "rate_card_exclusive_multiplier_range",
  "rate_option_multiplier_range",
  "rate_option_key_matches_dimension",
  "social_account_tokens_sealed",
  "social_account_live_has_token",
  "social_account_disconnected_clean",
  "video_slug_format",
  "video_title_len",
  "video_price_override_range",
  "video_exclusive_multiplier_range",
  "video_disabled_uses_subset",
  "video_object_keys",
  "video_original_ready",
  "video_published_requirements",
  "video_posting_other_label",
  "video_posting_url_shape",
  "video_posting_link_key",
  "video_posting_reason",
  "video_posting_verified_fields",
  "video_posting_unverifiable",
  "license_request_use_key",
  "license_request_term_key",
  "license_request_territory_key",
  "license_request_territory_code",
  "license_request_base_range",
  "license_request_multiplier_range",
  "license_request_exclusive_fields",
  "license_request_fee_bps_range",
  "license_request_fee_min_range",
  "license_request_money_nonneg",
  "license_request_total",
  "license_request_text_lengths",
  "license_request_buyer_email_lower",
  "license_request_buyer_time_zone_len",
  "license_request_token_hash_format",
  "license_request_buyer_token_sealed",
  "license_request_terms_version",
  "license_request_approval_window",
  "license_request_expires_after_auth",
  "license_request_hold_margin",
  "license_code_format",
  "license_terms_version",
  "license_dates",
  "license_revoked_fields",
  "license_object_keys",
  "money_movement_amount_positive",
  "money_movement_succeeded_fields",
  "download_event_ua_len",
  "stripe_event_test_mode_only",
  "email_log_entity_type",
  "email_log_provider",
  "email_log_recipient_hash",
  "email_log_key_len",
  "audit_event_action_format",
  // 0005_renewals (P22b)
  "license_request_auto_renew_opt_in",
  "license_request_origin_fields",
  "renewal_plan_amounts",
  "renewal_plan_off_reason",
  "renewal_plan_card_fields",
  "renewal_consent_target",
  "renewal_consent_text_version",
  "renewal_price_proposal_amounts",
  "renewal_price_proposal_direction",
  "renewal_price_proposal_window",
  "renewal_reservation_window",
  "renewal_reservation_amounts",
  "renewal_reservation_converted_fields",
];

// The four renewal [H1] CHECKs ship with P31a, never in a CORE migration (07 D60, D116).
const RENEWAL_H1_CHECKS = [
  "license_request_renewal_fields",
  "license_renewal_link",
  "renewal_plan_ended_fields",
  "renewal_price_proposal_responded_fields",
];

// Gone with the single-post ownership model (07 D65), the import path (D64), the H3/H6 columns (D16, D17) and the
// teen schema and payout country (D93, D94).
const REMOVED_COLUMNS = [
  "license.status",
  "social_account.token_version",
  "social_post.raw",
  "video.original_origin",
  "video.original_pending_key",
  "video.social_post_id",
  "video.verified_provider",
  "video.source_permalink",
  "video.source_provider_post_id",
  "video.show_platform_link",
  "license.pdf_object_key",
  "creator_profile.age_band",
  "creator_profile.adult_on",
  "creator_profile.payout_country",
];

describe("schema shape after 0005_renewals", () => {
  it("has exactly the 23 tables in public", async () => {
    const { rows: tables } = await db.execute<{ name: string }>(
      sql`select tablename as name from pg_tables where schemaname = 'public'`,
    );
    expect(TABLES).toHaveLength(23);
    expect(tables.map((t) => t.name).sort()).toEqual([...TABLES].sort());
  });

  it("has the 35 enums with the values.ts labels, in order", async () => {
    const { rows: dbEnums } = await db.execute<{
      name: string;
      labels: string[];
    }>(sql`
      select t.typname as name, array_agg(e.enumlabel::text order by e.enumsortorder) as labels
      from pg_type t join pg_enum e on e.enumtypid = t.oid
      where t.typnamespace = 'public'::regnamespace
      group by t.typname`);
    // enums.test.ts proves each pgEnum's values equal its values.ts tuple.
    const exports: unknown[] = Object.values(schema);
    const expected = exports
      .filter(isPgEnum)
      .map((e) => ({ name: e.enumName, labels: [...e.enumValues] }));
    const byName = (a: { name: string }, b: { name: string }) =>
      a.name.localeCompare(b.name);
    expect(dbEnums.sort(byName)).toEqual(expected.sort(byName));
    expect(dbEnums).toHaveLength(35);
    const labels = Object.fromEntries(dbEnums.map((e) => [e.name, e.labels]));
    expect(labels.currency).toEqual(["cad", "usd"]);
    expect(labels.license_request_status?.slice(-3)).toEqual([
      "renewal_pending",
      "renewal_canceled",
      "renewal_failed",
    ]);
    expect(labels.payment_action?.slice(-2)).toEqual([
      "renewal_charge",
      "renewal_checkout",
    ]);
  });

  it("has the eight currency columns: NOT NULL, type currency, a default only on payout_currency", async () => {
    // Rows: table, column, nullable, default (every column here has the type currency).
    const { rows: columns } = await db.execute<{
      table_name: string;
      column_name: string;
      is_nullable: string;
      column_default: string | null;
    }>(sql`
      select table_name, column_name, is_nullable, column_default
      from information_schema.columns
      where table_schema = 'public' and udt_name = 'currency'
      order by table_name, column_name`);
    expect(columns).toEqual([
      {
        table_name: "creator_profile",
        column_name: "payout_currency",
        is_nullable: "NO",
        column_default: "'cad'::currency",
      },
      {
        table_name: "license_request",
        column_name: "currency",
        is_nullable: "NO",
        column_default: null,
      },
      {
        table_name: "money_movement",
        column_name: "currency",
        is_nullable: "NO",
        column_default: null,
      },
      ...[
        "renewal_consent",
        "renewal_plan",
        "renewal_price_proposal",
        "renewal_reservation",
      ].map((table_name) => ({
        table_name,
        column_name: "currency",
        is_nullable: "NO",
        column_default: null,
      })),
      {
        table_name: "stripe_event",
        column_name: "platform_currency",
        is_nullable: "NO",
        column_default: null,
      },
    ]);
  });

  it("has exactly the 73 CORE CHECKs, and none of the renewal [H1] ones", async () => {
    // Filtered to public: every database also has two information_schema domain checks.
    const { rows: checks } = await db.execute<{ name: string }>(sql`
      select conname as name from pg_constraint
      where contype = 'c' and connamespace = 'public'::regnamespace`);
    expect(CORE_CHECKS).toHaveLength(73);
    expect(checks.map((c) => c.name).sort()).toEqual([...CORE_CHECKS].sort());
    expect(checks.filter((c) => RENEWAL_H1_CHECKS.includes(c.name))).toEqual(
      [],
    );
  });

  it("has none of the removed columns and no date-of-birth column", async () => {
    const { rows: columns } = await db.execute<{
      table_name: string;
      column_name: string;
    }>(sql`
      select table_name, column_name from information_schema.columns where table_schema = 'public'`);
    const present = new Set(
      columns.map((c) => `${c.table_name}.${c.column_name}`),
    );
    // The columns P03's Verify names, so an empty result can't pass this test.
    expect(
      [
        "video.postings_confirmed_at",
        "video.same_video_confirmed_at",
        "video.base_price_override_cents",
        "video.original_upload_id",
        "video.disabled_reason",
        "creator_profile.age_confirmed_at",
        "creator_profile.payout_currency",
      ].filter((column) => !present.has(column)),
    ).toEqual([]);
    expect(REMOVED_COLUMNS.filter((column) => present.has(column))).toEqual([]);
    expect(columns.filter((c) => c.column_name.includes("birth"))).toEqual([]);
  });
});

describe("0001_negative_balance_debits", () => {
  it("adds creator_profile.negative_balance_debits_enabled_at: a nullable timestamptz with no default (07 D139)", async () => {
    const { rows: columns } = await db.execute<{
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(sql`
      select data_type, is_nullable, column_default from information_schema.columns
      where table_schema = 'public' and table_name = 'creator_profile'
        and column_name = 'negative_balance_debits_enabled_at'`);
    expect(columns).toEqual([
      {
        data_type: "timestamp with time zone",
        is_nullable: "YES",
        column_default: null,
      },
    ]);
  });
});

describe("0002_exclusive_licenses", () => {
  it("adds exactly its 7 columns, with their types, nullability and defaults (07 D109, D111)", async () => {
    const { rows: columns } = await db.execute<{
      table_name: string;
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(sql`
      select table_name, column_name, data_type, is_nullable, column_default
      from information_schema.columns
      where table_schema = 'public'
        and column_name in ('exclusive', 'exclusive_enabled', 'exclusive_multiplier_bps')
      order by 1, 2`);
    expect(columns).toEqual([
      {
        table_name: "license",
        column_name: "exclusive",
        data_type: "boolean",
        is_nullable: "NO",
        column_default: "false",
      },
      {
        table_name: "license_request",
        column_name: "exclusive",
        data_type: "boolean",
        is_nullable: "NO",
        column_default: "false",
      },
      {
        table_name: "license_request",
        column_name: "exclusive_multiplier_bps",
        data_type: "integer",
        is_nullable: "NO",
        column_default: "10000",
      },
      {
        table_name: "rate_card",
        column_name: "exclusive_enabled",
        data_type: "boolean",
        is_nullable: "NO",
        column_default: "false",
      },
      {
        table_name: "rate_card",
        column_name: "exclusive_multiplier_bps",
        data_type: "integer",
        is_nullable: "NO",
        column_default: "30000",
      },
      {
        table_name: "video",
        column_name: "exclusive_enabled",
        data_type: "boolean",
        is_nullable: "YES",
        column_default: null,
      },
      {
        table_name: "video",
        column_name: "exclusive_multiplier_bps",
        data_type: "integer",
        is_nullable: "YES",
        column_default: null,
      },
    ]);
  });
});

describe("0004_buyer_licenses", () => {
  it("adds the My licenses index on (buyer_email, created_at DESC) (P20b)", async () => {
    const { rows } = await db.execute<{ indexdef: string }>(sql`
      select indexdef from pg_indexes
      where schemaname = 'public' and indexname = 'license_request_buyer_email_created_idx'`);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.indexdef).toContain(
      "ON public.license_request USING btree (buyer_email, created_at DESC)",
    );
  });
});

describe("0005_renewals", () => {
  it("adds the renewal columns with their types, nullability and defaults (07 D116)", async () => {
    const { rows: columns } = await db.execute<{
      table_name: string;
      column_name: string;
      udt_name: string;
      is_nullable: string;
      column_default: string | null;
    }>(sql`
      select table_name, column_name, udt_name, is_nullable, column_default
      from information_schema.columns
      where table_schema = 'public' and (
        (table_name = 'license_request' and column_name in ('origin', 'renewal_plan_id', 'renews_license_id',
          'renewal_reservation_id', 'auto_renew_opt_in', 'stripe_customer_id', 'renewal_due_at',
          'renewal_next_attempt_at', 'renewal_buyer_action_at', 'renewal_last_decline_code', 'renewal_closed_at'))
        or (table_name = 'license' and column_name in ('renewal_plan_id', 'renews_license_id'))
        or (table_name = 'renewal_plan' and column_name in ('status', 'auto_renew'))
        or (table_name in ('renewal_price_proposal', 'renewal_reservation') and column_name = 'status'))
      order by 1, 2`);
    const column = (
      table_name: string,
      column_name: string,
      udt_name: string,
      column_default: string | null = null,
      is_nullable = "YES",
    ) => ({ table_name, column_name, udt_name, is_nullable, column_default });
    expect(columns).toEqual([
      column("license", "renewal_plan_id", "uuid"),
      column("license", "renews_license_id", "uuid"),
      column("license_request", "auto_renew_opt_in", "bool", "false", "NO"),
      column(
        "license_request",
        "origin",
        "license_request_origin",
        "'checkout'::license_request_origin",
        "NO",
      ),
      column("license_request", "renewal_buyer_action_at", "timestamptz"),
      column("license_request", "renewal_closed_at", "timestamptz"),
      column("license_request", "renewal_due_at", "timestamptz"),
      column("license_request", "renewal_last_decline_code", "text"),
      column("license_request", "renewal_next_attempt_at", "timestamptz"),
      column("license_request", "renewal_plan_id", "uuid"),
      column("license_request", "renewal_reservation_id", "uuid"),
      column("license_request", "renews_license_id", "uuid"),
      column("license_request", "stripe_customer_id", "text"),
      column("renewal_plan", "auto_renew", "bool", "false", "NO"),
      column(
        "renewal_plan",
        "status",
        "renewal_plan_status",
        "'active'::renewal_plan_status",
        "NO",
      ),
      column(
        "renewal_price_proposal",
        "status",
        "renewal_proposal_status",
        "'pending'::renewal_proposal_status",
        "NO",
      ),
      column(
        "renewal_reservation",
        "status",
        "renewal_reservation_status",
        "'active'::renewal_reservation_status",
        "NO",
      ),
    ]);
  });

  it("adds the six partial indexes with their predicates (03 §3.7.2, §3.7b; 07 D138)", async () => {
    const { rows } = await db.execute<{
      indexname: string;
      indexdef: string;
    }>(sql`
      select indexname, indexdef from pg_indexes
      where schemaname = 'public' and indexdef like '% WHERE %'
        and (indexname like 'renewal_%' or indexname like 'license_request_%renewal%')
      order by indexname`);
    expect(
      rows.map((r) => [r.indexname, r.indexdef.split(" WHERE ")[1]]),
    ).toEqual([
      [
        "license_request_open_renewal_uidx",
        "(status = 'renewal_pending'::license_request_status)",
      ],
      [
        "license_request_renewal_due_idx",
        "(status = 'renewal_pending'::license_request_status)",
      ],
      [
        "renewal_price_proposal_due_idx",
        "(status = 'pending'::renewal_proposal_status)",
      ],
      [
        "renewal_price_proposal_open_uidx",
        "(status = ANY (ARRAY['scheduled'::renewal_proposal_status, 'pending'::renewal_proposal_status, 'expired'::renewal_proposal_status]))",
      ],
      [
        "renewal_reservation_due_idx",
        "(status = 'active'::renewal_reservation_status)",
      ],
      [
        "renewal_reservation_video_active_uidx",
        "(status = 'active'::renewal_reservation_status)",
      ],
    ]);
  });
});
