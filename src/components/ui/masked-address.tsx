import { maskEmail } from "@/lib/sign-in";

/**
 * "m…@domain." as one block on its own line when it fits. The ellipsis is a line-break opportunity, so "m…@" is kept
 * together; a domain wider than the column still wraps (07 D153). Shared by /sign-in's code step and InlineEmailCode.
 */
export function MaskedAddress({ email }: { email: string }) {
  const masked = maskEmail(email);
  const at = masked.indexOf("@") + 1;
  return (
    <span className="inline-block max-w-full">
      <span className="whitespace-nowrap">{masked.slice(0, at)}</span>
      {masked.slice(at)}.
    </span>
  );
}
