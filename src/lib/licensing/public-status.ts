// A license's only status (research/license.md §6.2; 07 D16, D117): computed, never stored. Pure.

export type PublicLicenseStatus =
  | "valid"
  | "upcoming"
  | "expired"
  | "revoked"
  | "not_found";

/**
 * Revoked wins; then a term that hasn't started is upcoming (a paid renewal term, 07 D117); a license is expired from
 * the instant it ends; no license is not_found.
 */
export function publicStatus(
  l: { revokedAt: Date | null; startsAt: Date; endsAt: Date | null } | null,
  now: Date,
): PublicLicenseStatus {
  if (!l) return "not_found";
  if (l.revokedAt && l.revokedAt <= now) return "revoked";
  if (now < l.startsAt) return "upcoming";
  if (l.endsAt && now >= l.endsAt) return "expired";
  return "valid";
}
