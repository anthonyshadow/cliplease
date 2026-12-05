import "server-only";

// A provider's send failure (P26), by kind and the provider's code only: never its message, the email's body, a link,
// an address or the API key.

export type EmailSendErrorKind =
  | "not_allowed"
  | "rate_limited"
  | "transient"
  | "permanent";

export class EmailSendError extends Error {
  /** email_log.error's code, `<kind>:<providerCode>`: the provider's error name or our own ("transient:timeout"). */
  readonly code: string;
  /** Sending again can't help: the provider refused this email, not this moment. */
  readonly final: boolean;

  constructor({
    kind,
    providerCode,
  }: {
    kind: EmailSendErrorKind;
    providerCode: string;
  }) {
    const code = `${kind}:${providerCode}`;
    super(code);
    this.name = "EmailSendError";
    this.code = code;
    this.final = kind === "not_allowed" || kind === "permanent";
  }
}
