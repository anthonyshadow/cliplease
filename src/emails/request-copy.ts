import { APP_NAME } from "@/lib/app-name";
import { sentences } from "@/lib/format";
import { INBOX_COPY } from "@/lib/licensing/inbox";
import { amountsIn } from "@/lib/licensing/license-record";
import {
  type DeclinedView,
  REQUEST_STATUS_COPY,
} from "@/lib/licensing/request-status";

// The request and license emails' words (05 §8; 01 §4.8). The subject is also the headline (05 §8 callout 2); the
// licensee name in it can't hold a web address (WEB_ADDRESS_RE, owner answer Q-136 a). Button labels, footers and the test-mode line
// were proposed copy, confirmed by the owner (Q-124 a, Q-125 a). Pure: the templates and the sender share it.

export const REQUEST_EMAIL_COPY = {
  newSubject: (licenseeName: string, title: string) =>
    `New request: ${licenseeName} wants to license “${title}”`,
  receivedSubject: (handle: string) => `Request sent to @${handle}`,
  newBody: (scope: string, price: string, deadline: string) =>
    `${scope}. You get ${price}. Answer by ${deadline}. If you don't answer, the hold is released.`,
  /** 04 §11.5: the Inbox row's line, word for word (07 D49). */
  autoApproveFellBack: INBOX_COPY.autoApproveFellBack,
  /** 04 §11.5: request-new's line for an exclusive request, the Inbox's word for word (07 D49, D111). */
  exclusiveNew: INBOX_COPY.exclusiveLine,
  /** request-new while the creator's payouts aren't active (07 D74, D77). */
  setUpPayouts: (deadline: string) =>
    `Set up payouts to approve before ${deadline}.`,
  /** 05 §8 callout 3: the status page's waiting sentence, word for word (07 D49). */
  receivedBody: REQUEST_STATUS_COPY.waitingBody,
  /** 05 §8 (owner answer Q-152). */
  receivedAutoBody: (handle: string, total: string, deadline: string) =>
    sentences(
      REQUEST_STATUS_COPY.autoApproves(handle),
      `Your card has a hold of ${total} until it's approved, and we'll email your file and license in a moment.`,
      `If it can't be approved automatically, @${handle} has until ${deadline} to approve.`,
    ),
  /** Owner answer Q-173: request-received's line for an exclusive request; with auto-approve on, only its kind (as /r). */
  exclusiveReceived: REQUEST_STATUS_COPY.exclusiveWaiting,
  /** An opted-in request's line after it, in both wordings (07 D114): /r's, word for word. */
  autoRenewReceived: REQUEST_STATUS_COPY.autoRenewPending,
  /** license-approved (05 §8): the subject names the code, never a link or key (07 D34). */
  approvedSubject: (code: string) => `Approved: your license ${code} is ready`,
  /** /r's approved sentence, word for word (01 §4.8). */
  approvedBody: REQUEST_STATUS_COPY.approvedBody,
  /** request-declined (05 §8): the same subject whatever the reason. */
  declinedSubject: "Not approved: you weren't charged",
  /** Its first paragraph: /r's "Not approved" body for the request's DeclinedView, word for word (05 §8 callout 3). */
  declinedBody: {
    declined: REQUEST_STATUS_COPY.declinedBody,
    video_disabled: () => REQUEST_STATUS_COPY.videoDisabledBody,
    exclusive_conflict: () => REQUEST_STATUS_COPY.exclusiveConflictBody,
  } satisfies Record<DeclinedView, (handle: string) => string>,
  /** 05 §8 callout 11 (07 D113): license-approved's line for an exclusive license; `endDate` formatLicenseDate's (07 D84). */
  exclusiveApproved: (endDate: string) =>
    `This license is exclusive: no one else can license this video until ${endDate}.`,
  /** Under the exclusive line for a chain with auto-renewal off, any length (07 D123, D133). */
  doesntRenewAutomatically:
    "This license doesn't renew automatically. You can renew it from My licenses.",
  /** 05 §8 callout 10, 07 D98: under the first paragraph, /l's and the PDF's line word for word. */
  amountsIn,
  licenseLine: (code: string) => `License ${code}`,
  /** Owner answer Q-194: license-approved's footer line above verifyLead, followed by the {APP_URL}/licenses link. */
  seeAllLicenses: "See all your licenses:",
  /** 05 §8 callout 7: followed by the {APP_URL}/verify/{code} link and a period. */
  verifyLead: "Anyone can check this license at",
  /** /r's approved button, word for word (Q-141). */
  getFileAndLicense: REQUEST_STATUS_COPY.getFileAndLicense,
  reviewRequest: "Review request",
  seeRequestStatus: "See request status",
  orOpen: "Or open:",
  buyerReason: `You got this email because you requested a license on ${APP_NAME}.`,
  creatorReason: `You got this email because you have a creator account on ${APP_NAME}.`,
  questions: "Questions? Reply to this email.",
  testMode: "Test mode. No real money moved.",
} as const;
