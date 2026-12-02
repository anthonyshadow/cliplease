"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { startCheckout } from "@/app/(public)/u/[handle]/[slug]/actions";
import { LICENSE_COLUMNS } from "@/components/layout/gutter";
import { Banner } from "@/components/ui/banner";
import { Notice } from "@/components/ui/notice";
import { runAction } from "@/components/ui/run-action";
import type { RateDimension } from "@/lib/domain/values";
import { formatDeadline, formatDelta, formatMoney } from "@/lib/format";
import { creditLine } from "@/lib/licensing/credit";
import {
  detailsErrors,
  type FormErrors,
  type FormField,
} from "@/lib/licensing/details";
import {
  LICENSE_PAGE_COPY,
  type LicensePageDTO,
} from "@/lib/licensing/license-page";
import { rateOptionLabel, rateOptionOneLiner } from "@/lib/licensing/options";
import {
  isAutoRenewEligible,
  licenseDeltaCents,
  licenseTypeOptions,
  offeredOptions,
  quoteFor,
  repairSelection,
  type Selection,
  selectionKey,
  selectLicenseType,
  type TileKeys,
  termMovedMessage,
  territoryToChoose,
  withOption,
} from "@/lib/licensing/selection";
import { licenseSummary } from "@/lib/licensing/summary";
import type { Quote } from "@/lib/pricing/compute-quote";
import { RENEWAL_OPT_IN_COPY } from "@/lib/renewals/opt-in";
import { formText, GENERIC_ERROR_MESSAGE } from "@/lib/result";
import { SIGN_IN_COPY } from "@/lib/sign-in";
import { HOUR_MS } from "@/lib/time";
import { normalizeEmail } from "@/lib/validation/email";
import { InlineEmailCode } from "./inline-email-code";
import { HoldCopy, LicenseDetails, twoTone } from "./license-details";
import { LicenseSummary } from "./license-summary";
import { LicenseTypeGroup } from "./license-type-group";
import { OptionGroup, OptionTile } from "./option-group";
import { PriceBar } from "./price-bar";
import { RenewalOptIn } from "./renewal-opt-in";
import {
  CountriesSheet,
  TERRITORY_SELECT_ID,
  TerritorySelect,
} from "./territory-picker";

const COPY = LICENSE_PAGE_COPY;

type Refusal = Awaited<ReturnType<typeof startCheckout>>;

/**
 * A refusal's banner above "Your details" (05 §4.1 States); `priced`: a total that answered the choice it was sent
 * with, so a new choice or a repair of that choice drops it.
 */
type PageNotice = { tone: "info" | "error"; text: string; priced?: boolean };

/**
 * Where focus goes once the page has re-rendered: the first field in error, the banner, a moved option group, or the
 * auto-renewal block's next step (the code field, else Send code).
 */
type FocusTarget = "invalid" | "notice" | "gone" | "optIn";

/**
 * The auto-renewal box, ticked for the choice `for` names (selectionKey): any other choice clears it (04 §9.7).
 * `confirmed`: the email is confirmed. `required`: "Confirm your email…" is due.
 */
type OptIn = { for: string; confirmed: boolean; required: boolean };

/** The posted details, for the press-time check. */
const detailsOf = (data: FormData) => ({
  licenseeName: formText(data, "licenseeName"),
  contactName: formText(data, "contactName"),
  buyerEmail: formText(data, "buyerEmail"),
  intendedUse: formText(data, "intendedUse"),
  acceptTerms: data.get("acceptTerms") === "on",
});

/** The quote for a choice the page offers: offeredOptions only shows options that fit, so there always is one. */
function quoteOf(page: LicensePageDTO, selection: Selection): Quote {
  const result = quoteFor(page.options, selection, {
    platformFeeBps: page.platformFeeBps,
    platformFeeMinCents: page.platformFeeMinCents,
  });
  if (!result?.ok)
    throw new Error("License page: an offered choice has no price");
  return result.quote;
}

/** The viewer's zone and the time the page mounted; null in the server render and before mount (02 §4.4). */
function useViewerClock() {
  const [viewer, setViewer] = useState<{
    timeZone: string;
    now: number;
  } | null>(null);
  useEffect(() => {
    setViewer({
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      now: Date.now(),
    });
  }, []);
  return viewer;
}

/**
 * The license page's live part (01 J7; 05 §4.1): "What you get.", the Use, Term, Territory and License type tiles, the
 * summary, the details form, the hold copy, and the PriceBar last, in the right-hand column from lg
 * (LICENSE_COLUMNS.main; the server page renders the left one). Every amount comes from the one quote (computeQuote; the
 * server recomputes it, 01 G.1). A tap on One country or One region moves focus into its select; arrow keys don't, so
 * they stay in the group (owner answer Q-113 a).
 *
 * Request license (P16a; 05 §4.1 "Submit"): every field is checked on press and focus goes to the first problem; then
 * startCheckout, with the column inert and "Starting checkout…" until the page leaves for Checkout. A refusal shows its
 * banner and gives focus to it; a change on the server refreshes the page (a new price, an option gone: its group moves
 * to an option still offered and says so, the buyer's details kept; an Exclusive the video can't take any more: back to
 * Standard, saying so; a video reserved or licensed exclusively meanwhile: the server's notice in place of this part; a
 * video gone: the 404).
 *
 * Auto-renewal (P22c; 04 §9.36; owner answers Q-222, Q-225): an exclusive term shows RenewalOptIn under the License type
 * group. Ticking it opens InlineEmailCode on the page's one Email value; a session with that email confirms it at once.
 * The form posts `autoRenew` only while the box is ticked and confirmed. A press with it ticked and unconfirmed asks for
 * the code; `auth_required` (the session ended) reopens the block at Send; a new price unticks it and says so.
 */
export function LicensePageClient({
  page,
  submissionId,
}: {
  page: LicensePageDTO;
  /** A fresh id per server render (P16a's idempotency key). */
  submissionId: string;
}) {
  const { video, creator, options } = page;
  const router = useRouter();
  const [stored, setSelection] = useState(page.selection);
  // The choice as it stands on today's options: after a refresh, a group whose option is gone moves (01 J7.10).
  const { selection, gone } = repairSelection(
    options,
    stored,
    page.availability,
    page.platformFeeBps,
  );
  const typeTiles = licenseTypeOptions(
    options,
    selection,
    page.availability,
    page.platformFeeBps,
  );
  const [termMoved, setTermMoved] = useState("");
  const viewer = useViewerClock();
  const pointer = useRef(false);
  const main = useRef<HTMLDivElement>(null);
  const [errors, setErrors] = useState<FormErrors>({});
  const [notice, setNotice] = useState<PageNotice | null>(null);
  const [pending, setPending] = useState(false);
  const [focus, setFocus] = useState<FocusTarget | null>(null);
  const [email, setEmail] = useState("");
  const [session, setSession] = useState(page.sessionEmail);
  const [optIn, setOptIn] = useState<OptIn | null>(null);
  // A new key starts InlineEmailCode over at Send (after `auth_required`).
  const [codeRound, setCodeRound] = useState(0);
  const eligible = isAutoRenewEligible(selection);
  const choiceKey = selectionKey(selection);
  const ticked = eligible && optIn?.for === choiceKey;
  // Any change of choice, a refresh's repair included, clears the box before it paints (04 §9.7, §9.36).
  if (optIn !== null && !ticked) setOptIn(null);
  const confirmed = ticked && optIn.confirmed;
  // The refresh moved the choice that total answered: it goes before it paints, and the moved group speaks instead.
  if (notice?.priced && gone.length > 0) {
    setNotice(null);
    setFocus("gone");
  }
  // A failed Checkout's fresh submission, until the server renders a newer one (07 D31).
  const [fresh, setFresh] = useState<{ for: string; id: string } | null>(null);
  const currentSubmissionId =
    fresh?.for === submissionId ? fresh.id : submissionId;
  const goneGroup = gone[0];
  useEffect(() => {
    if (!focus) return;
    const find = (selector: string) =>
      main.current?.querySelector<HTMLElement>(selector);
    if (focus === "optIn") {
      (
        find("[data-renewal-opt-in] [data-inline-code]") ??
        find("[data-renewal-opt-in] [data-send-code]")
      )?.focus();
    } else if (focus === "gone") {
      // Waits for the refresh that brings the new options.
      if (!goneGroup) return;
      // An Exclusive gone with the whole group (the offer off) has no radio: the banner says it.
      (
        find(`input[name="${goneGroup}"]:checked`) ??
        find("[data-license-notice]")
      )?.focus();
    } else {
      find(
        focus === "notice" ? "[data-license-notice]" : '[aria-invalid="true"]',
      )?.focus();
    }
    setFocus(null);
  }, [focus, goneGroup]);
  // Back from Checkout restores a page that was still waiting: let the buyer press again.
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) setPending(false);
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);
  const [focusSelect, setFocusSelect] = useState(false);
  useEffect(() => {
    if (!focusSelect) return;
    setFocusSelect(false);
    document.getElementById(TERRITORY_SELECT_ID)?.focus();
  }, [focusSelect]);

  const quote = quoteOf(page, selection);
  const chooseTerritory = territoryToChoose(selection);
  const offered = offeredOptions(options, selection, page.platformFeeBps);
  const total = formatMoney(quote.totalCents, quote.currency);
  const delta = <G extends RateDimension | "type">(
    group: G,
    key: TileKeys[G],
  ) => {
    const cents = licenseDeltaCents(
      options,
      selection,
      group,
      key,
      page.platformFeeBps,
    );
    return cents === null ? null : formatDelta(cents, options.currency);
  };
  const dropPricedNotice = () =>
    setNotice((current) => (current?.priced ? null : current));
  const choose = <G extends RateDimension>(group: G, key: Selection[G]) => {
    if (group === "territory" && key !== "worldwide" && pointer.current) {
      setFocusSelect(true);
    }
    setSelection(withOption(selection, group, key));
    setTermMoved("");
    dropPricedNotice();
  };
  const chooseType = (exclusive: boolean) => {
    const moved = selectLicenseType(options, selection, exclusive);
    setSelection(moved.selection);
    setTermMoved(
      moved.movedTermKey
        ? termMovedMessage(rateOptionLabel(moved.movedTermKey))
        : "",
    );
    dropPricedNotice();
  };
  const setError = (field: FormField, message: string | undefined) =>
    setErrors((current) => ({ ...current, [field]: message }));
  const setCode = (territoryCode: string | null) => {
    setSelection({ ...selection, territoryCode });
    setError("territoryCode", undefined);
    dropPricedNotice();
  };
  const say = (tone: PageNotice["tone"], text: string, priced = false) => {
    setNotice({ tone, text, priced });
    setFocus("notice");
  };
  const tick = (checked: boolean) => {
    if (!checked) {
      setOptIn(null);
      return;
    }
    const signedIn = session !== null && normalizeEmail(email) === session;
    setOptIn({ for: choiceKey, confirmed: signedIn, required: false });
    if (signedIn) setEmail(session);
  };
  const emailConfirmed = (address: string) => {
    setSession(address);
    setEmail(address);
    setOptIn((current) => current && { ...current, confirmed: true });
  };

  async function submit(form: HTMLFormElement) {
    if (pending) return;
    // One country or One region with nothing chosen: the press asks for it (04 §9.3).
    if (chooseTerritory) {
      document.getElementById(TERRITORY_SELECT_ID)?.focus();
      return;
    }
    // Read before any state changes: a re-render resets the hidden inputs to their props.
    const data = new FormData(form);
    const problems = detailsErrors(detailsOf(data));
    // The box ticked without a confirmed email: nothing is sent; the block asks for the code, first in the page's order.
    const unconfirmed = ticked && !confirmed;
    if (unconfirmed || Object.keys(problems).length > 0) {
      setErrors(problems);
      if (unconfirmed) {
        setOptIn({ ...optIn, required: true });
        setFocus("optIn");
      } else {
        setFocus("invalid");
      }
      return;
    }
    setErrors({});
    setNotice(null);
    // The press takes the choice as shown: a later refresh can't bring back what the page dropped (an Exclusive, at its
    // price), and what the term line said is over.
    setSelection(selection);
    setTermMoved("");
    setPending(true);
    const result: Refusal | null = await runAction(() => startCheckout(data));
    // null: on its way to Checkout; the column stays inert until the page leaves.
    if (result === null) return;
    setPending(false);
    refused(result);
  }

  function refused(result: Refusal) {
    switch (result.error.code) {
      case "invalid": {
        const fields = result.error.fields;
        if (!fields) return say("error", GENERIC_ERROR_MESSAGE);
        setErrors(
          Object.fromEntries(
            Object.entries(fields).map(([field, [message]]) => [
              field,
              message,
            ]),
          ),
        );
        setFocus("invalid");
        return;
      }
      case "price_changed": {
        // The consent was for the old price: the box unticks, and the banner says so (owner answer Q-225).
        const changed = COPY.pricesChanged(
          formatMoney(result.totalCents ?? quote.totalCents, options.currency),
        );
        setOptIn(null);
        say(
          "info",
          ticked ? `${changed} ${RENEWAL_OPT_IN_COPY.priceUnticked}` : changed,
          true,
        );
        router.refresh();
        return;
      }
      case "auth_required":
        // The session ended since the code: confirm again, from Send.
        setSession(null);
        setCodeRound((round) => round + 1);
        setOptIn(
          (current) =>
            current && { ...current, confirmed: false, required: true },
        );
        setFocus("optIn");
        router.refresh();
        return;
      case "auto_renew_not_allowed":
        return say("error", RENEWAL_OPT_IN_COPY.notAllowed);
      case "option_disabled":
      case "exclusive_unavailable":
        setFocus("gone");
        router.refresh();
        return;
      case "not_available":
      case "video_reserved":
      case "licensed_exclusively":
        router.refresh();
        return;
      case "already_submitted":
        return say("info", COPY.alreadySubmitted);
      case "checkout_failed":
        if (result.submissionId) {
          setFresh({ for: submissionId, id: result.submissionId });
        }
        return say("error", GENERIC_ERROR_MESSAGE);
      default:
        return say(
          "error",
          navigator.onLine === false
            ? SIGN_IN_COPY.offline
            : GENERIC_ERROR_MESSAGE,
        );
    }
  }
  const summary = licenseSummary({
    useKey: selection.use,
    termKey: selection.term,
    territoryKey: selection.territory,
    territoryCode: selection.territoryCode,
    handle: creator.handle,
    creditLine: creditLine({
      handle: creator.handle,
      primary: page.postings.primary,
    }),
    containsMusic: video.containsMusic,
    identifiablePeople: video.identifiablePeople,
    exclusive: selection.exclusive,
    renewal:
      confirmed && eligible
        ? {
            totalCents: quote.totalCents,
            currency: quote.currency,
            termKey: selection.term,
          }
        : null,
  });
  // With no group to show it under (the offer went off), an Exclusive gone says so in the banner's place.
  const banner: PageNotice | null =
    notice ??
    (gone.includes("exclusive") && typeTiles.length === 0
      ? { tone: "info", text: COPY.optionGone }
      : null);

  return (
    <>
      <div ref={main} inert={pending} className={LICENSE_COLUMNS.main}>
        <Notice title={COPY.whatYouGet.title}>{COPY.whatYouGet.body}</Notice>
        <OptionGroup
          legend={twoTone(COPY.headings.use)}
          error={gone.includes("use") ? COPY.optionGone : undefined}
        >
          <div className="flex flex-col gap-3">
            {offered.use.map((option) => (
              <OptionTile
                key={option.key}
                name="use"
                value={option.key}
                title={option.label}
                checked={selection.use === option.key}
                disabled={!option.enabled}
                onChange={() => choose("use", option.key)}
                description={
                  option.enabled ? rateOptionOneLiner(option.key) : undefined
                }
                reason={
                  option.disabledReason === "music"
                    ? COPY.musicDisabled
                    : undefined
                }
                delta={option.enabled ? delta("use", option.key) : null}
              />
            ))}
          </div>
        </OptionGroup>
        <OptionGroup
          legend={twoTone(COPY.headings.term)}
          error={gone.includes("term") ? COPY.optionGone : undefined}
        >
          <div className="grid grid-cols-2 gap-3">
            {offered.term.map((option) => (
              <OptionTile
                key={option.key}
                name="term"
                value={option.key}
                title={option.label}
                checked={selection.term === option.key}
                disabled={!option.enabled}
                onChange={() => choose("term", option.key)}
                reason={
                  option.disabledReason === "exclusive_term"
                    ? COPY.exclusiveTerm
                    : undefined
                }
                delta={option.enabled ? delta("term", option.key) : null}
                deltaPlacement="below"
              />
            ))}
          </div>
        </OptionGroup>
        <OptionGroup
          legend={twoTone(COPY.headings.territory)}
          error={gone.includes("territory") ? COPY.optionGone : undefined}
          onPointerDown={() => {
            pointer.current = true;
          }}
          onKeyDown={() => {
            pointer.current = false;
          }}
        >
          <div className="flex flex-col gap-3">
            {offered.territory.map((option) => {
              const selected = selection.territory === option.key;
              const select =
                selected && option.key !== "worldwide" ? (
                  <TerritorySelect
                    territory={option.key}
                    code={selection.territoryCode}
                    error={errors.territoryCode}
                    onChange={setCode}
                  />
                ) : null;
              return (
                <OptionTile
                  key={option.key}
                  name="territory"
                  value={option.key}
                  title={option.label}
                  checked={selected}
                  onChange={() => choose("territory", option.key)}
                  description={rateOptionOneLiner(option.key)}
                  delta={delta("territory", option.key)}
                  picker={
                    option.key === "region" ? (
                      <>
                        {select}
                        <CountriesSheet />
                      </>
                    ) : (
                      select
                    )
                  }
                />
              );
            })}
          </div>
        </OptionGroup>
        {typeTiles.length > 0 ? (
          <LicenseTypeGroup
            tiles={typeTiles}
            exclusive={selection.exclusive}
            delta={(key) => delta("type", key)}
            onChoose={chooseType}
            error={gone.includes("exclusive") ? COPY.optionGone : undefined}
            termMoved={termMoved}
          />
        ) : null}
        {eligible ? (
          <RenewalOptIn
            termKey={selection.term}
            price={quote}
            termStartsAt={page.renderedAt}
            checked={ticked}
            onCheckedChange={tick}
          >
            {ticked ? (
              <InlineEmailCode
                key={codeRound}
                email={email}
                onEmailChange={setEmail}
                sessionEmail={session}
                confirmed={confirmed}
                required={optIn.required}
                onConfirmed={emailConfirmed}
              />
            ) : null}
          </RenewalOptIn>
        ) : null}
        <LicenseSummary summary={summary} currency={options.currency} />
        {banner ? (
          <div data-license-notice tabIndex={-1} className="rounded-md">
            <Banner tone={banner.tone} live={false}>
              {banner.text}
            </Banner>
          </div>
        ) : null}
        <LicenseDetails
          handle={creator.handle}
          email={email}
          onEmailChange={setEmail}
          emailLocked={confirmed}
          errors={errors}
          onError={setError}
          onSubmit={submit}
          values={{
            videoId: video.id,
            useKey: selection.use,
            termKey: selection.term,
            territoryKey: selection.territory,
            territoryCode: selection.territoryCode ?? "",
            exclusive: selection.exclusive,
            autoRenew: confirmed,
            submissionId: currentSubmissionId,
            expectedTotalCents: quote.totalCents,
            timeZone: viewer?.timeZone ?? "",
          }}
        />
        <HoldCopy
          handle={creator.handle}
          total={total}
          currency={options.currency}
          autoApprove={creator.autoApprove}
          exclusive={selection.exclusive}
          deadline={
            !creator.autoApprove && viewer
              ? formatDeadline(
                  new Date(viewer.now + creator.approvalWindowHours * HOUR_MS),
                  viewer.timeZone,
                )
              : null
          }
        />
      </div>
      <PriceBar
        quote={quote}
        title={video.title}
        handle={creator.handle}
        chooseTerritory={chooseTerritory}
        ready={viewer !== null}
        pending={pending}
      />
    </>
  );
}
