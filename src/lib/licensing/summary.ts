// The license summary as a buyer reads it (01 §4.7; 04 §9.5): License v1's summary template filled from a choice and the
// video's flags. Pure, so the license page fills it live and /l and the PDF (P20) fill it from a snapshot.
import { APP_NAME } from "../app-name";
import {
  type Currency,
  isOneOf,
  RENEWABLE_TERM_KEYS,
  type RenewableTermKey,
  type TermKey,
  type TerritoryKey,
  type UseKey,
} from "../domain/values";
import { formatMoney } from "../format";
import {
  fillLicenseV1,
  LICENSE_V1_EXCLUSIVE_SECTION_ID,
  LICENSE_V1_SUMMARY,
  type LicenseSummaryRow,
} from "../legal/license-v1-summary";
import { type RenewalView, renewalIntervalLabel } from "../renewals/display";
import { rateOptionLabel, rateOptionOneLiner } from "./options";
import { territoryInSentence, territoryLabel } from "./selection";

export type SummaryInput = {
  useKey: UseKey;
  termKey: TermKey;
  territoryKey: TerritoryKey;
  territoryCode: string | null;
  handle: string;
  /** creditLine()'s bare line; the summary adds the quotes. */
  creditLine: string;
  containsMusic: boolean;
  identifiablePeople: boolean;
  /** What follows the territory: the page's "for 1 year from approval" by default; P20 passes "until 20 Nov 2027". */
  termPhrase?: string;
  /** An exclusive license: "You get · Exclusivity" in place of "Not included · Exclusivity" (07 D113). */
  exclusive?: boolean;
  /** Auto-renewal on (an exclusive license only): "You get · Renewal" at the renewal's total (04 §9.5; 07 D142). */
  renewal?: SummaryRenewal | null;
};

/** What the Renewal row states: the interval of the term and the total each renewal charges. */
export type SummaryRenewal = {
  totalCents: number;
  currency: Currency;
  termKey: RenewableTermKey;
};

export type FilledSummary = {
  heading: string;
  groups: { title: string; rows: { label: string; text: string }[] }[];
  /** "This summary is not the license." and the link that names the legal text. */
  footer: { note: string; link: { text: string; href: string } };
};

/** A chain's Renewal row while auto-renewal is on, at the agreed price (/l, 04 §10.2 item 9a); else null. */
export function summaryRenewal(
  view: RenewalView | null,
): SummaryRenewal | null {
  if (!view?.autoRenew || !view.agreedPrice) return null;
  if (!isOneOf(RENEWABLE_TERM_KEYS, view.termKey)) return null;
  return {
    totalCents: view.agreedPrice.totalCents,
    currency: view.agreedPrice.currency,
    termKey: view.termKey,
  };
}

/** "for 1 year from approval" · "with no end date" (01 §4.7's {for {term_label} from approval | with no end date}). */
export const termPhrase = (termKey: TermKey) =>
  termKey === "perpetual"
    ? "with no end date"
    : `for ${rateOptionLabel(termKey)} from approval`;

// The footer template ends "…: /legal/license/v1"; 04 §9.5 makes the sentence before the colon the link.
const FOOTER = /^(.+?\.) (.+): (\/\S+)$/;

/**
 * The summary for a standard or exclusive license: rows show when they have no condition, match the license's kind,
 * match the video's music or people flag, or (the Renewal row) auto-renewal is on; a group with no rows is left out. An exclusive
 * summary names its type in the heading, opens with "You get" and links the legal text's "Exclusive licenses" section
 * (04 §9.5; 07 D113).
 */
export function licenseSummary(input: SummaryInput): FilledSummary {
  const phrase = input.termPhrase ?? termPhrase(input.termKey);
  const renewal = input.exclusive ? (input.renewal ?? null) : null;
  const values = {
    app_name: APP_NAME,
    use_label: rateOptionLabel(input.useKey),
    term_label: rateOptionLabel(input.termKey),
    territory_label: territoryLabel(input.territoryKey, input.territoryCode),
    territory: territoryInSentence(input.territoryKey, input.territoryCode),
    // The one-liner is a sentence of its own; the row goes on after it.
    use_one_liner: rateOptionOneLiner(input.useKey).replace(/\.$/, ""),
    term_phrase: phrase,
    exclusive_phrase: phrase,
    creator_handle: `@${input.handle}`,
    credit_line: `“${input.creditLine}”`,
    ...(renewal
      ? {
          renewal_interval: renewalIntervalLabel(renewal.termKey),
          renewal_total: formatMoney(renewal.totalCents, renewal.currency),
        }
      : {}),
  };
  const shown = ({ when }: LicenseSummaryRow) =>
    when === undefined ||
    when === (input.exclusive ? "exclusive" : "standard") ||
    (when === "auto_renew" && renewal !== null) ||
    (when === "contains_music" && input.containsMusic) ||
    (when === "identifiable_people" && input.identifiablePeople);
  const fill = (text: string) => fillLicenseV1(text, values);
  const footer = FOOTER.exec(fill(LICENSE_V1_SUMMARY.footer));
  if (!footer) throw new Error("License v1: the summary footer changed shape");
  const href = input.exclusive
    ? `${footer[3]}#${LICENSE_V1_EXCLUSIVE_SECTION_ID}`
    : footer[3];
  return {
    heading: fill(
      input.exclusive
        ? LICENSE_V1_SUMMARY.exclusiveHeading
        : LICENSE_V1_SUMMARY.heading,
    ),
    groups: LICENSE_V1_SUMMARY.groups
      .map((group) => ({
        title: group.title,
        rows: group.rows
          .filter(shown)
          .map((row) => ({ label: row.label, text: fill(row.text) })),
      }))
      .filter((group) => group.rows.length > 0),
    footer: { note: footer[1], link: { text: footer[2], href } },
  };
}
