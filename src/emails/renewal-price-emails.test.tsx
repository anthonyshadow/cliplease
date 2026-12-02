import { describe, expect, it } from "vitest";
import { formatEmailDateTime } from "@/lib/format";
import { renewalPriceFor } from "@/lib/renewals/price";
import {
  renewalPriceDecreasedSubject,
  renewalPriceProposedSubject,
  renewalPriceResponseSubject,
} from "@/server/email/subjects";
import { RENEWAL_RECORD_TEMPLATES } from "@/server/email/templates";
import { BARE_DOLLAR, visibleText } from "../../tests/helpers/money";
import { AGREED_PRICE } from "../../tests/helpers/renewal-view-fixtures";
import { renderEmail } from "./render";
import type { RenewalEmailData } from "./renewal-copy";
import {
  type DecreaseApplies,
  RenewalPriceDecreased,
} from "./renewal-price-decreased";
import {
  type PriceChangeEmailFacts,
  RenewalPriceProposed,
} from "./renewal-price-proposed";
import { RenewalPriceResponse } from "./renewal-price-response";

// The price emails (owner answers Q-239, Q-240; 05 §8 where it fits): an increase with 45 days' notice and its free
// extension, the informational one with auto-renewal off, a decrease's three timings and the decline. The worked
// example renews Sat 20 Nov 2027 15:00 UTC in America/Toronto; CA$5,197.50 rises to CA$5,775.00 or falls to CA$4,400.00.

const ENDS = new Date("2027-11-20T15:00:00Z");
const DATE = formatEmailDateTime(ENDS, "America/Toronto");
const MANAGE_URL =
  "http://localhost:3100/licenses/5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f";

const RAISED = renewalPriceFor(525_000, "cad", 1000);
const LOWERED = renewalPriceFor(400_000, "cad", 1000);

const data = (autoRenew = true): RenewalEmailData => ({
  renewalDay: "20 Nov 2027",
  card: { brand: "visa", last4: "4242" },
  facts: {
    licenseCode: "CL-7K3M-9QXA",
    videoTitle: "Caught a wave",
    autoRenew,
    date: DATE,
    renewalPrice: RAISED,
    pendingChange: autoRenew ? { newPrice: RAISED, respondBy: DATE } : null,
    manageUrl: MANAGE_URL,
  },
});

const change = (newPrice = RAISED): PriceChangeEmailFacts => ({
  handle: "maya",
  newPrice,
  oldPrice: AGREED_PRICE,
  interval: "every year",
});

const proposed = (variant: "notice" | "extension" | "informational") =>
  renderEmail(
    <RenewalPriceProposed
      data={data(variant !== "informational")}
      variant={variant}
      change={change()}
    />,
  );

const decreased = (applies: DecreaseApplies) =>
  renderEmail(
    <RenewalPriceDecreased
      data={data(applies !== "if_you_renew")}
      applies={applies}
      change={change(LOWERED)}
      nextTermStart={
        applies === "from_next_term"
          ? "Mon 20 Nov 2028, 10:00 AM EST (15:00 UTC)"
          : null
      }
    />,
  );

const declined = () =>
  renderEmail(
    <RenewalPriceResponse data={data(false)} declined={RAISED} handle="maya" />,
  );

const BREAKDOWN =
  "CA$5,775.00 per renewal (every year; license CA$5,250.00 + service fee CA$525.00)";
const EXTENDED = `To give you 45 days' notice, we've extended your current term to ${DATE} at no charge.`;

describe("renewal-price-proposed (owner answers Q-239, Q-240)", () => {
  it("notice: the new price per renewal, up from the old total, charged on the renewal date unless auto-renewal is turned off", async () => {
    expect(
      renewalPriceProposedSubject({
        variant: "notice",
        title: "Caught a wave",
        renewalDay: "20 Nov 2027",
      }),
    ).toBe("New renewal price for “Caught a wave” from 20 Nov 2027");
    const { html, text } = await proposed("notice");
    expect(text).toContain(
      `@maya changed the renewal price to ${BREAKDOWN}, up from CA$5,197.50.`,
    );
    expect(text).toContain(
      `Your renewal on ${DATE} will be charged CA$5,775.00. You don't need to do anything. If you don't want to renew at this price, turn off auto-renewal before ${DATE} in My licenses.`,
    );
    expect(text).not.toContain(EXTENDED);
    expect(text).toContain("Manage auto-renewal");
    expect(html).toContain(MANAGE_URL);
    expect(html).toContain(`CA$5,775.00 from ${DATE}.`);
  });

  it("extension: adds the free extension to the notice", async () => {
    const { text } = await proposed("extension");
    expect(text).toContain(EXTENDED);
    expect(text).toContain(`Your renewal on ${DATE} will be charged`);
  });

  it("informational: auto-renewal is off, so nothing is charged and there is no deadline", async () => {
    expect(
      renewalPriceProposedSubject({
        variant: "informational",
        title: "Caught a wave",
        total: "CA$5,775.00",
      }),
    ).toBe("The renewal price for “Caught a wave” is now CA$5,775.00");
    const { html, text } = await proposed("informational");
    expect(text).toContain(
      "@maya changed the renewal price to CA$5,775.00. Nothing is charged automatically.",
    );
    expect(text).not.toContain("If you don't want to renew at this price");
    expect(html).not.toContain(">Price change<");
  });
});

describe("renewal-price-decreased (05 §8; 07 D119 rules 1, 3, 4)", () => {
  it.each<[DecreaseApplies, string]>([
    ["next_renewal", `It applies to your renewal on ${DATE}.`],
    [
      "from_next_term",
      "It applies from the term that starts on Mon 20 Nov 2028, 10:00 AM EST (15:00 UTC).",
    ],
    ["if_you_renew", "It applies if you renew."],
  ])(
    "%s: the old and new totals and when it applies",
    async (applies, when) => {
      expect(renewalPriceDecreasedSubject("CA$4,400.00")).toBe(
        "Your renewal price went down to CA$4,400.00",
      );
      const { text } = await decreased(applies);
      expect(text).toContain(
        "@maya lowered the renewal price for “Caught a wave” from CA$5,197.50 to CA$4,400.00 per renewal (every year; license CA$4,000.00 + service fee CA$400.00).",
      );
      expect(text).toContain(when);
    },
  );
});

describe("renewal-price-response (07 D137)", () => {
  it("declined: auto-renewal off, valid to the end, the declined price for a manual renewal, and no hold (Q-242)", async () => {
    expect(renewalPriceResponseSubject()).toBe(
      "You declined the new renewal price",
    );
    const { text } = await declined();
    expect(text).toContain(
      `Auto-renewal is now off. Your license stays valid until ${DATE}, and you can still renew at CA$5,775.00 until then. After it ends, @maya can license this video to others.`,
    );
  });
});

describe("hygiene (07 D34, D98)", () => {
  it("no subject holds a link, a key or six digits in a row; no bare dollar; the manage URL in the text", async () => {
    const subjects = [
      renewalPriceProposedSubject({
        variant: "notice",
        title: "Caught a wave",
        renewalDay: "20 Nov 2027",
      }),
      renewalPriceProposedSubject({
        variant: "informational",
        title: "Caught a wave",
        total: "CA$5,775.00",
      }),
      renewalPriceDecreasedSubject("CA$4,400.00"),
      renewalPriceResponseSubject(),
    ];
    for (const subject of subjects) {
      expect(subject).not.toMatch(/http|cliplease\.com|\/l\/|\?t=|\d{6}/);
    }
    const rendered = await Promise.all([
      proposed("notice"),
      proposed("extension"),
      proposed("informational"),
      decreased("next_renewal"),
      decreased("from_next_term"),
      decreased("if_you_renew"),
      declined(),
    ]);
    for (const { html, text } of rendered) {
      expect(visibleText(html)).not.toMatch(BARE_DOLLAR);
      expect(text).not.toMatch(BARE_DOLLAR);
      expect(text).toContain(MANAGE_URL);
      expect(text).not.toMatch(/\/l\/|\?t=|4242/);
    }
  });
});

describe("RENEWAL_RECORD_TEMPLATES (J13.23; 07 D129)", () => {
  it("keeps the eleven renewal templates and license-approved, never sign-in codes or requests", () => {
    expect(RENEWAL_RECORD_TEMPLATES).toHaveLength(12);
    expect(RENEWAL_RECORD_TEMPLATES).toContain("renewal-price-proposed");
    expect(RENEWAL_RECORD_TEMPLATES).not.toContain("sign-in-code");
    expect(RENEWAL_RECORD_TEMPLATES).not.toContain("request-new");
  });
});
