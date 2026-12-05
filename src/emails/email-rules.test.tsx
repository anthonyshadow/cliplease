import type { ReactElement } from "react";
import { describe, expect, it } from "vitest";
import { APP_NAME } from "@/lib/app-name";
import { formatEmailDateTime } from "@/lib/format";
import { priceWithBreakdown, RENEWAL_COPY } from "@/lib/renewals/display";
import { RENEWAL_OPT_IN_COPY } from "@/lib/renewals/opt-in";
import { renewalPriceFor } from "@/lib/renewals/price";
import { RENEWAL_REMINDER_MODES } from "@/lib/renewals/reminders";
import {
  licensePath,
  myLicensePath,
  myLicensesPath,
  renewalTermsPath,
  requestDetailPath,
  requestStatusPath,
  verifyPath,
} from "@/lib/urls";
import * as subjects from "@/server/email/subjects";
import { RENEWAL_RECORD_TEMPLATES } from "@/server/email/templates";
import type { EmailTemplateId } from "@/server/email/types";
import { env } from "@/server/env";
import { cad, visibleText } from "../../tests/helpers/money";
import { AGREED_PRICE } from "../../tests/helpers/renewal-view-fixtures";
import { AutoRenewChanged } from "./auto-renew-changed";
import { LicenseApproved } from "./license-approved";
import { renderEmail } from "./render";
import type { RenewalEmailData } from "./renewal-copy";
import { RENEWAL_EMAIL_COPY } from "./renewal-copy";
import { RenewalLocked } from "./renewal-locked";
import { RenewalPaymentFailed } from "./renewal-payment-failed";
import { RenewalPriceDecreased } from "./renewal-price-decreased";
import { RenewalPriceProposed } from "./renewal-price-proposed";
import { RenewalPriceResponse } from "./renewal-price-response";
import { RenewalReminder } from "./renewal-reminder";
import { RenewalReservation } from "./renewal-reservation";
import { RenewalSucceeded } from "./renewal-succeeded";
import { RequestDeclined } from "./request-declined";
import { RequestNew } from "./request-new";
import { RequestReceived } from "./request-received";
import { SignInCode } from "./sign-in-code";

// P26 Task 6: the rules every CORE email keeps, checked across all of them with the URLs built as the composers build
// them (`${env.APP_URL}${path}`). renewal-price-reminder has no template: a higher price is told, not asked (owner
// answers Q-235–Q-240), so nothing queues it. The buyer reads times in America/Toronto, the creator in
// America/Vancouver (each recipient's own zone).

const APP = env.APP_URL;
const REQUEST_ID = "7d3c0a52-5b1e-4f7e-9f61-0d6f4a1b2c3d";
const LICENSE_ID = "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f";
const TOKEN = "A".repeat(43);
const CODE = "CL-7K3M-9QXA";
const SIGN_IN_CODE = "482913";
const BUYER_ZONE = "America/Toronto";
const CREATOR_ZONE = "America/Vancouver";
const SCOPE = "Paid social ads · 1 year · Worldwide";

const CREATOR_URL = `${APP}${requestDetailPath(REQUEST_ID)}`;
const BUYER_URL = `${APP}${requestStatusPath(REQUEST_ID, TOKEN)}`;
const LICENSE_URL = `${APP}${licensePath(TOKEN)}`;
const MANAGE_URL = `${APP}${myLicensePath(LICENSE_ID)}`;

const EXPIRES = new Date("2026-10-17T18:32:00Z");
const ENDS = new Date("2027-11-20T15:00:00Z");
const HOLD = new Date("2027-12-20T15:00:00Z");
const REQUEST_DEADLINE = formatEmailDateTime(EXPIRES, CREATOR_ZONE);
const BUYER_DEADLINE = formatEmailDateTime(EXPIRES, BUYER_ZONE);
const RENEWAL_DATE = formatEmailDateTime(ENDS, BUYER_ZONE);
const HOLD_DATE = formatEmailDateTime(HOLD, BUYER_ZONE);
const RAISED = renewalPriceFor(525_000, "cad", 1000);
const LOWERED = renewalPriceFor(400_000, "cad", 1000);

const data = (
  o: { autoRenew?: boolean; reservedUntil?: string; raised?: boolean } = {},
): RenewalEmailData => ({
  renewalDay: "20 Nov 2027",
  card: { brand: "visa", last4: "4242" },
  facts: {
    licenseCode: CODE,
    videoTitle: "Caught a wave",
    autoRenew: o.autoRenew ?? true,
    date: RENEWAL_DATE,
    renewalPrice: AGREED_PRICE,
    pendingChange: o.raised
      ? { newPrice: RAISED, respondBy: RENEWAL_DATE }
      : null,
    reservedUntil: o.reservedUntil ?? null,
    manageUrl: MANAGE_URL,
  },
});

const change = (newPrice = RAISED) => ({
  handle: "maya",
  newPrice,
  oldPrice: AGREED_PRICE,
  interval: "every year",
});

type Email = {
  /** Which of the template's variants, when it has several. */
  variant?: string;
  element: ReactElement;
  subject: string;
  /** The one button's URL; null for sign-in-code. */
  button: string | null;
  /** formatEmailDateTime strings in the recipient's zone the email must print. */
  times: readonly string[];
};

type SentTemplate = Exclude<EmailTemplateId, "renewal-price-reminder">;

const EMAILS = {
  "sign-in-code": [
    {
      element: <SignInCode code={SIGN_IN_CODE} />,
      subject: subjects.signInCodeSubject(),
      button: null,
      times: [],
    },
  ],
  "request-new": [
    {
      element: (
        <RequestNew
          licenseeName="Daily Laughs Media LLC"
          title="First snow"
          scope={SCOPE}
          licensePriceCents={157_500}
          currency="cad"
          expiresAt={EXPIRES}
          timeZone={CREATOR_ZONE}
          payoutsActive
          fellBack={false}
          exclusiveEndsAt={null}
          url={CREATOR_URL}
        />
      ),
      subject: subjects.requestNewSubject(
        "Daily Laughs Media LLC",
        "First snow",
      ),
      button: CREATOR_URL,
      times: [REQUEST_DEADLINE],
    },
  ],
  "request-received": [
    {
      element: (
        <RequestReceived
          handle="maya"
          title="First snow"
          scope={SCOPE}
          amountTotalCents={173_250}
          currency="cad"
          expiresAt={EXPIRES}
          timeZone={BUYER_ZONE}
          autoApprove={false}
          exclusive={false}
          autoRenewOptIn={false}
          url={BUYER_URL}
        />
      ),
      subject: subjects.requestReceivedSubject("maya"),
      button: BUYER_URL,
      times: [BUYER_DEADLINE],
    },
  ],
  "license-approved": [
    {
      variant: "exclusive, auto-renewal on",
      element: (
        <LicenseApproved
          handle="maya"
          title="First snow"
          scope={SCOPE}
          code={CODE}
          amountTotalCents={173_250}
          currency="cad"
          url={LICENSE_URL}
          licensesUrl={`${APP}${myLicensesPath}`}
          verifyUrl={`${APP}${verifyPath(CODE)}`}
          exclusiveEndsAt={ENDS}
          renewal={{
            autoRenew: true,
            price: AGREED_PRICE,
            termKey: "y1",
            endsAt: ENDS,
            timeZone: BUYER_ZONE,
            lockedFromStart: false,
            manageUrl: MANAGE_URL,
            termsUrl: `${APP}${renewalTermsPath}`,
          }}
        />
      ),
      subject: subjects.licenseApprovedSubject(CODE),
      button: LICENSE_URL,
      times: [RENEWAL_DATE],
    },
  ],
  "request-declined": [
    {
      element: (
        <RequestDeclined
          handle="maya"
          title="First snow"
          scope={SCOPE}
          statusReason="creator"
          url={BUYER_URL}
        />
      ),
      subject: subjects.requestDeclinedSubject(),
      button: BUYER_URL,
      times: [],
    },
  ],
  "renewal-locked": [
    {
      element: <RenewalLocked data={data()} />,
      subject: subjects.renewalLockedSubject(
        cad(AGREED_PRICE.totalCents),
        "20 Nov 2027",
      ),
      button: MANAGE_URL,
      times: [RENEWAL_DATE],
    },
  ],
  "renewal-reminder": RENEWAL_REMINDER_MODES.map((mode) => ({
    variant: mode,
    element: (
      <RenewalReminder
        data={data({ autoRenew: mode !== "renew_manually" })}
        mode={mode}
      />
    ),
    subject: subjects.renewalReminderSubject(mode, "20 Nov 2027"),
    button: MANAGE_URL,
    times: [RENEWAL_DATE],
  })),
  "renewal-price-proposed": (
    ["notice", "extension", "informational"] as const
  ).map((variant) => ({
    variant,
    element: (
      <RenewalPriceProposed
        data={data({
          autoRenew: variant !== "informational",
          raised: variant !== "informational",
        })}
        variant={variant}
        change={change()}
      />
    ),
    subject: subjects.renewalPriceProposedSubject(
      variant === "informational"
        ? {
            variant,
            title: "Caught a wave",
            total: cad(RAISED.totalCents),
          }
        : {
            variant: "notice",
            title: "Caught a wave",
            renewalDay: "20 Nov 2027",
          },
    ),
    button: MANAGE_URL,
    times: [RENEWAL_DATE],
  })),
  "renewal-price-decreased": (
    ["next_renewal", "from_next_term", "if_you_renew"] as const
  ).map((applies) => ({
    variant: applies,
    element: (
      <RenewalPriceDecreased
        data={data({ autoRenew: applies !== "if_you_renew" })}
        applies={applies}
        change={change(LOWERED)}
        nextTermStart={
          applies === "from_next_term"
            ? formatEmailDateTime(new Date("2028-11-20T15:00:00Z"), BUYER_ZONE)
            : null
        }
      />
    ),
    subject: subjects.renewalPriceDecreasedSubject(cad(LOWERED.totalCents)),
    button: MANAGE_URL,
    times: [RENEWAL_DATE],
  })),
  "renewal-price-response": [
    {
      element: (
        <RenewalPriceResponse
          data={data({ autoRenew: false })}
          declined={RAISED}
          handle="maya"
        />
      ),
      subject: subjects.renewalPriceResponseSubject(),
      button: MANAGE_URL,
      times: [RENEWAL_DATE],
    },
  ],
  "auto-renew-changed": (
    [
      { kind: "off", handle: "maya", changedOn: "5 Dec 2026" },
      { kind: "on", interval: "every year" },
      { kind: "system", reason: "video_unavailable" },
    ] as const
  ).map((c) => ({
    variant: c.kind,
    element: (
      <AutoRenewChanged
        data={data({ autoRenew: c.kind === "on" })}
        change={c}
      />
    ),
    subject: subjects.autoRenewChangedSubject(c.kind),
    button: MANAGE_URL,
    times: [RENEWAL_DATE],
  })),
  "renewal-succeeded": [
    {
      element: (
        <RenewalSucceeded
          receipt={{
            code: "CL-H2QW-8MZT",
            paid: AGREED_PRICE,
            startsAt: "20 Nov 2027, 15:00 UTC",
            endsAt: "20 Nov 2028, 15:00 UTC",
            endDay: "20 Nov 2028",
            lockLine: null,
            url: LICENSE_URL,
          }}
          next={data()}
        />
      ),
      subject: subjects.renewalSucceededSubject("CL-H2QW-8MZT", "20 Nov 2028"),
      // 05 §8: Get file and license, to the new term's /l/<token>.
      button: LICENSE_URL,
      times: [RENEWAL_DATE],
    },
  ],
  "renewal-payment-failed": (
    ["soft", "needs_authentication", "new_card", "confirm"] as const
  ).map((variant) => ({
    variant,
    element: <RenewalPaymentFailed data={data()} variant={variant} />,
    subject: subjects.renewalPaymentFailedSubject(),
    // Pay now lives on the license in My licenses.
    button: MANAGE_URL,
    times: [RENEWAL_DATE],
  })),
  "renewal-reservation-started": [
    {
      element: (
        <RenewalReservation
          data={data({ autoRenew: false, reservedUntil: HOLD_DATE })}
          endDay="20 Dec 2027"
          email={{ kind: "started" }}
        />
      ),
      subject: subjects.reservationStartedSubject(
        "Caught a wave",
        "20 Dec 2027",
      ),
      button: MANAGE_URL,
      times: [RENEWAL_DATE, HOLD_DATE],
    },
  ],
  "renewal-reservation-reminder": [
    {
      element: (
        <RenewalReservation
          data={data({ autoRenew: false, reservedUntil: HOLD_DATE })}
          endDay="20 Dec 2027"
          email={{ kind: "reminder", handle: "maya", term: "1 year" }}
        />
      ),
      subject: subjects.reservationReminderSubject(
        "Caught a wave",
        "20 Dec 2027",
      ),
      button: MANAGE_URL,
      times: [RENEWAL_DATE, HOLD_DATE],
    },
  ],
} satisfies Record<SentTemplate, readonly Email[]>;

const RENEWAL_TEMPLATES = new Set<EmailTemplateId>(
  RENEWAL_RECORD_TEMPLATES.filter((t) => t !== "license-approved"),
);

const CASES = Object.entries(EMAILS).flatMap(([template, emails]) =>
  emails.map((email: Email) => ({
    template: template as SentTemplate,
    name: email.variant ? `${template} (${email.variant})` : template,
    ...email,
  })),
);

/** Every `<a>` tag's href, and which of them are React Email buttons (its Button styles `mso-padding-alt`). */
function anchors(html: string) {
  return [...html.matchAll(/<a\b[^>]*>/g)].map(([tag]) => ({
    href: /\bhref="([^"]*)"/.exec(tag)?.[1]?.replaceAll("&amp;", "&") ?? "",
    button: tag.includes("mso-padding-alt"),
  }));
}

/** A zoned time as formatEmailDateTime prints it: "Sat 20 Nov 2027, 10:00 AM EST (15:00 UTC)". */
const ZONED_TIME =
  /[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2} \d{4}, \d{1,2}:\d{2} [AP]M [A-Z][A-Za-z0-9+-]* \((?:[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}, )?\d{2}:\d{2} UTC\)/g;
/** A term's bound stated in UTC alone ("20 Nov 2027, 15:00 UTC"), as license-approved's and renewal-succeeded's terms. */
const UTC_TIME = /\d{2}:\d{2} UTC/g;
const ANY_TIME = /\d{1,2}:\d{2}/;
/** A social platform's address (07 D70): no email links to or prints a posting. */
const PLATFORM =
  /tiktok\.com|instagram\.com|youtube\.com|youtu\.be|facebook\.com|fb\.watch|\b(?:x|twitter)\.com|threads\.net|snapchat\.com/i;

describe("every CORE email's rules (P26; 05 §8; 07 D70, D98, D123)", () => {
  // EMAILS' type already makes it name every sent template, once each.
  it("checks RenewalFacts in all ten renewal templates", () => {
    expect(
      Object.keys(EMAILS).filter((t) =>
        RENEWAL_TEMPLATES.has(t as EmailTemplateId),
      ),
    ).toHaveLength(10);
  });

  it.each(CASES)(
    "$name: one button, its URL printed, every URL on APP_URL, no posting",
    async ({ element, button }) => {
      const { html, text } = await renderEmail(element);
      const links = anchors(html);
      if (button === null) {
        expect(links).toEqual([]);
        expect(html).not.toMatch(/<button|<img/i);
        return;
      }
      expect(links.filter((a) => a.button).map((a) => a.href)).toEqual([
        button,
      ]);
      expect(text).toContain(`Or open: ${button}`);
      for (const { href } of links)
        expect(href.startsWith(`${APP}/`)).toBe(true);
      for (const url of text.match(/https?:\/\/[^\s)\]]+/g) ?? []) {
        expect(url.startsWith(`${APP}/`), url).toBe(true);
      }
      expect(html).not.toMatch(PLATFORM);
    },
  );

  it.each(CASES)(
    "$name: amounts only as CA$, times in the recipient's zone with the UTC part, ASCII",
    async ({ element, times }) => {
      const { html, text } = await renderEmail(element);
      for (const shown of [text, visibleText(html)]) {
        expect(shown.replaceAll("CA$", "")).not.toContain("$");
      }
      for (const time of times) expect(text).toContain(time);
      const printed = [
        ...(text.match(ZONED_TIME) ?? []),
        ...(text.match(UTC_TIME) ?? []),
      ];
      for (const time of printed) expect(time).toMatch(/^[\x20-\x7e]+$/);
      expect(text.replace(ZONED_TIME, "").replace(UTC_TIME, "")).not.toMatch(
        ANY_TIME,
      );
    },
  );

  it("license-approved names the currency (07 D98)", async () => {
    const [approved] = EMAILS["license-approved"];
    const { text } = await renderEmail(approved.element);
    expect(text).toContain("Amounts in Canadian dollars (CAD).");
  });

  it.each(CASES.filter((c) => RENEWAL_TEMPLATES.has(c.template)))(
    "$name: RenewalFacts with the date, auto-renewal, the agreed price's breakdown and the manage link (07 D123; docs/08 §6)",
    async ({ element }) => {
      const { html, text } = await renderEmail(element);
      expect(html).toContain(`>${RENEWAL_EMAIL_COPY.facts.license}<`);
      expect(html).toContain(`${CODE} · Caught a wave`);
      expect(html).toContain(`>${RENEWAL_COPY.facts.autoRenewal}<`);
      expect(html).toContain(`>${RENEWAL_COPY.facts.renewalPrice}<`);
      expect(text).toContain(priceWithBreakdown(AGREED_PRICE));
      expect(text).toContain(RENEWAL_DATE);
      expect(text).toContain(RENEWAL_OPT_IN_COPY.manageLink);
      expect(
        anchors(html).filter((a) => !a.button && a.href === MANAGE_URL).length,
      ).toBeGreaterThanOrEqual(1);
    },
  );

  it("shows a waiting price change in RenewalFacts", async () => {
    const [notice] = EMAILS["renewal-price-proposed"];
    const { html } = await renderEmail(notice.element);
    expect(html).toContain(`>${RENEWAL_EMAIL_COPY.facts.priceChange}<`);
  });

  it.each(CASES)(
    "$name: its subject holds no code, token or link",
    ({ subject }) => {
      expect(subject).not.toMatch(/\d{6}|\d{3} \d{3}/);
      expect(subject).not.toContain(TOKEN);
      expect(subject).not.toMatch(/https?:|\/l\/|\?t=|www\./);
    },
  );

  it("the request subjects read as 05 §8 writes them, the name from APP_NAME", () => {
    const subject = (t: SentTemplate) => EMAILS[t][0].subject;
    expect(subject("sign-in-code")).toBe(`Your ${APP_NAME} sign-in code`);
    expect(subject("request-new")).toBe(
      "New request: Daily Laughs Media LLC wants to license “First snow”",
    );
    expect(subject("request-received")).toBe("Request sent to @maya");
    expect(subject("license-approved")).toBe(
      `Approved: your license ${CODE} is ready`,
    );
    expect(subject("request-declined")).toBe(
      "Not approved: you weren't charged",
    );
  });
});
