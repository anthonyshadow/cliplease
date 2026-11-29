import type { Currency } from "@/lib/domain/values";
import { formatEmailDateTime, formatMoney } from "@/lib/format";
import { EmailLayout } from "./components/email-layout";
import { REQUEST_EMAIL_COPY as COPY } from "./request-copy";

export type RequestReceivedProps = {
  handle: string;
  title: string;
  scope: string;
  amountTotalCents: number;
  currency: Currency;
  expiresAt: Date;
  /** The buyer's zone (license_request.buyer_time_zone, 07 D84). */
  timeZone: string;
  /** license_request.auto_approve, the snapshot (07 D81). */
  autoApprove: boolean;
  /** An exclusive request: adds its line under the body (owner answer Q-173). */
  exclusive: boolean;
  /** The buyer turned on auto-renewal (07 D114): adds its line after the exclusive one. */
  autoRenewOptIn: boolean;
  /** The buyer's /r link, with its key: never logged. */
  url: string;
};

/** request-received, to the buyer when the hold is placed (05 §8; 01 §4.8). */
export function RequestReceived(p: RequestReceivedProps) {
  const deadline = formatEmailDateTime(p.expiresAt, p.timeZone);
  const total = formatMoney(p.amountTotalCents, p.currency);
  const body = p.autoApprove ? COPY.receivedAutoBody : COPY.receivedBody;
  return (
    <EmailLayout
      audience="buyer"
      headline={COPY.receivedSubject(p.handle)}
      paragraphs={[
        body(p.handle, total, deadline),
        p.exclusive ? COPY.exclusiveReceived(p.handle, p.autoApprove) : null,
        p.autoRenewOptIn ? COPY.autoRenewReceived(p.handle) : null,
      ].filter((paragraph) => paragraph !== null)}
      context={[p.title, p.scope]}
      button={{ label: COPY.seeRequestStatus, url: p.url }}
    />
  );
}
