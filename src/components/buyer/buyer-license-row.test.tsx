// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { BuyerLicenseRow as BuyerLicenseRowData } from "@/server/buyers/queries";
import { FIRST_SNOW } from "../../../tests/helpers/license-snapshot-fixtures";
import { BARE_DOLLAR } from "../../../tests/helpers/money";
import { renewalView } from "../../../tests/helpers/renewal-view-fixtures";
import { BuyerLicenseRow } from "./buyer-license-row";

afterEach(cleanup);

const LICENSE_ID = "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f";

/** @maya's "First snow", a standard 1-year license, valid. */
const ROW: BuyerLicenseRowData = {
  licenseId: LICENSE_ID,
  videoId: FIRST_SNOW.video.id,
  code: FIRST_SNOW.code,
  videoTitle: FIRST_SNOW.video.title,
  creatorHandle: FIRST_SNOW.creator.handle,
  status: "valid",
  exclusive: false,
  startsAt: FIRST_SNOW.startsAt,
  endsAt: FIRST_SNOW.endsAt,
  renewal: null,
  nextTerm: null,
};

const row = (over: Partial<BuyerLicenseRowData> = {}) =>
  render(
    <ul>
      <BuyerLicenseRow license={{ ...ROW, ...over }} />
    </ul>,
  );

const link = () => screen.getByRole("link");

describe("BuyerLicenseRow (04 §9.37; 05 §4.9)", () => {
  it("is one link to the license's page, named {title}, {code}, {status} and described by lines 2–3", () => {
    row();
    expect(
      screen.getByRole("link", {
        name: "First snow, CL-7K3M-9QXA, Valid",
        description:
          /@maya · CL-7K3M-9QXA.*Standard.*15 Oct 2026 – 15 Oct 2027 \(UTC\)/,
      }),
    ).toBe(link());
    expect(link().getAttribute("href")).toBe(`/licenses/${LICENSE_ID}`);
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows the bare poster route, the title, the filled Valid pill, the handle with the code and Standard", () => {
    const { container } = row();
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      `/api/media/posters/${FIRST_SNOW.video.id}`,
    );
    const title = screen.getByText("First snow");
    expect(title.className).toContain("line-clamp-2");
    expect(screen.getByText("Valid").className).toContain("bg-cleared");
    const code = screen.getByText("CL-7K3M-9QXA");
    expect(code.className).toContain("tracking-code");
    expect(code.parentElement?.textContent).toBe("@maya · CL-7K3M-9QXA");
    expect(screen.getByText("Standard").tagName).toBe("SPAN");
    expect(
      screen.getByText("15 Oct 2026 – 15 Oct 2027 (UTC)").textContent,
    ).toBe("15 Oct 2026 – 15 Oct 2027 (UTC)");
  });

  it("tags an exclusive license with the neutral Exclusive pill instead of Standard", () => {
    row({ exclusive: true });
    expect(screen.getByText("Exclusive").className).toContain("bg-fill");
    expect(screen.queryByText("Standard")).toBeNull();
  });

  it("reads From {start} · No end date for a Perpetual license", () => {
    row({ endsAt: null });
    expect(screen.getByText("From 15 Oct 2026 · No end date")).toBeTruthy();
    expect(screen.queryByText(/\(UTC\)/)).toBeNull();
  });

  it("prints the days in UTC, not the viewer's", () => {
    // Half an hour from midnight UTC at each end: any other zone moves one of the two days.
    row({
      startsAt: "2026-10-15T00:30:00.000Z",
      endsAt: "2026-11-14T23:30:00.000Z",
    });
    expect(screen.getByText("15 Oct 2026 – 14 Nov 2026 (UTC)")).toBeTruthy();
  });

  it.each([
    ["expired", "Expired", "bg-fill"],
    ["revoked", "Revoked", "bg-danger-tint"],
  ] as const)("keeps its dates with the %s pill", (status, label, tone) => {
    row({ status });
    expect(screen.getByText(label).className).toContain(tone);
    expect(
      screen.getByRole("link", { name: `First snow, CL-7K3M-9QXA, ${label}` }),
    ).toBeTruthy();
    expect(screen.getByText("15 Oct 2026 – 15 Oct 2027 (UTC)")).toBeTruthy();
  });

  it("shows no amount, and never a bare $ (Q-192; 07 D98)", () => {
    const { container } = row({ exclusive: true });
    expect(container.textContent).not.toMatch(BARE_DOLLAR);
    expect(container.textContent).not.toContain("$");
  });

  it("gives a renewal chain Line 4: the status line and «Auto-renew off», no repeated sentence (07 D134; Q-218)", () => {
    const ends = "2027-11-20T15:00:00.000Z";
    row({
      exclusive: true,
      endsAt: ends,
      renewal: renewalView(),
    });
    expect(
      screen.getByRole("link", {
        name: "First snow, CL-7K3M-9QXA, Valid, Auto-renew off",
        description: /Ends on 20 Nov 2027 · Auto-renewal off.*Auto-renew off/,
      }),
    ).toBe(link());
    expect(link().textContent).not.toContain("Auto-renewal is off.");
  });

  it("reads an opted-in chain's Line 4 as Renews on {date} · Auto-renewal on, with the solid-dot pill (P22c)", () => {
    row({
      exclusive: true,
      endsAt: "2027-11-20T15:00:00.000Z",
      renewal: renewalView({ autoRenew: true, displayState: "auto_renew_on" }),
    });
    expect(
      screen.getByRole("link", {
        name: "First snow, CL-7K3M-9QXA, Valid, Auto-renew on",
        description: /Renews on 20 Nov 2027 · Auto-renewal on/,
      }),
    ).toBe(link());
    expect(link().textContent).not.toMatch(/4242|Visa/);
  });

  it("adds the lock line once the price locked, and none before (owner answer Q-227)", () => {
    const opted = renewalView({
      autoRenew: true,
      displayState: "auto_renew_on",
    });
    row({ exclusive: true, renewal: opted });
    expect(link().textContent).not.toContain("Price locked");
    cleanup();
    row({
      exclusive: true,
      renewal: { ...opted, lockedPrice: opted.agreedPrice },
    });
    expect(
      screen.getByText("Price locked: CA$5,197.50, renews on 20 Nov 2027."),
    ).toBeTruthy();
  });

  it("gives a standard license no Line 4", () => {
    row();
    expect(link().textContent).not.toMatch(/renew/i);
  });

  it("reads an upcoming term's start on line 3 (04 §9.37; 07 D117)", () => {
    row({ status: "upcoming" });
    expect(link().textContent).toContain("Starts on 15 Oct 2026");
    expect(screen.getByText("Upcoming")).toBeTruthy();
  });

  it("names a paid upcoming next term on the running term's row, with the hollow Upcoming pill (P22e)", () => {
    row({
      exclusive: true,
      nextTerm: { code: "CL-5RJN-3VDE", startsAt: "2027-10-15T14:32:00.000Z" },
    });
    expect(
      screen.getByRole("link", {
        name: "First snow, CL-7K3M-9QXA, Valid",
        description: /Next term CL-5RJN-3VDE starts on 15 Oct 2027\./,
      }),
    ).toBe(link());
    const pill = screen.getByText("Upcoming");
    expect(pill.className).not.toContain("bg-cleared");
    expect(link().textContent).not.toMatch(BARE_DOLLAR);
  });

  it("gives an upcoming renewal term its own row: «Upcoming», Starts on, and the chain's Line 4 (P22e)", () => {
    row({
      exclusive: true,
      status: "upcoming",
      startsAt: "2027-10-15T14:32:00.000Z",
      endsAt: "2028-10-15T14:32:00.000Z",
      renewal: renewalView({ autoRenew: true, displayState: "auto_renew_on" }),
    });
    expect(link().textContent).toContain("Starts on 15 Oct 2027");
    expect(link().textContent).toContain("Auto-renewal on");
    expect(link().textContent).not.toContain("Next term");
  });
});
