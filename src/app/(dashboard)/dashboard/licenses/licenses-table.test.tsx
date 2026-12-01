// @vitest-environment jsdom
import { cleanup, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CreatorLicense } from "@/server/licensing/licenses";
import { LicensesTable } from "./licenses-table";

afterEach(cleanup);

const VALID: CreatorLicense = {
  id: "1f0e2d3c-4b5a-4968-8776-5a4b3c2d1e0f",
  code: "CL-7K3M-9QXA",
  status: "valid",
  exclusive: false,
  licenseeName: "Daily Laughs Media LLC",
  title: "First snow",
  scope: "Paid social ads · 1 year · Worldwide",
  issuedAt: "2026-10-15T14:32:00.000Z",
  startsAt: "2026-10-15T14:32:00.000Z",
  endsAt: "2027-10-15T14:32:00.000Z",
  licensePriceCents: 157500,
  currency: "cad",
  refunded: false,
  payout: {
    transferStatus: "succeeded",
    transferAmountCents: 157500,
    transferCurrency: "cad",
    takenBack: false,
  },
  downloads: 2,
  renewal: null,
};

const EXCLUSIVE_EXPIRED: CreatorLicense = {
  ...VALID,
  id: "2a1b0c9d-8e7f-4a6b-9c5d-4e3f2a1b0c9d",
  code: "CL-5RJN-3VDE",
  status: "expired",
  exclusive: true,
  title: "Caught a wave",
  issuedAt: "2025-11-20T15:00:00.000Z",
  licensePriceCents: 472500,
  payout: {
    transferStatus: "pending",
    transferAmountCents: 472500,
    transferCurrency: "cad",
    takenBack: false,
  },
  downloads: 1,
};

const REVOKED: CreatorLicense = {
  ...VALID,
  id: "3b2c1d0e-9f8a-4b7c-8d6e-5f4a3b2c1d0e",
  code: "CL-4F8T-2WRB",
  status: "revoked",
  licenseeName: "Morning Show Network",
  title: "Rooftop storm timelapse",
  scope: "Organic social repost · 30 days · Worldwide",
  issuedAt: "2026-08-31T09:05:00.000Z",
  licensePriceCents: 15000,
  payout: {
    transferStatus: null,
    transferAmountCents: null,
    transferCurrency: null,
    takenBack: false,
  },
  downloads: 0,
};

/** Revoked with the refund and the take-back done (07 D86, D99). */
const REFUNDED: CreatorLicense = {
  ...VALID,
  id: "4c3d2e1f-0a9b-4c8d-9e7f-6a5b4c3d2e1f",
  code: "CL-9P2D-6HNC",
  status: "revoked",
  refunded: true,
  payout: { ...VALID.payout, takenBack: true },
};

function renderTable() {
  const { container } = render(
    <LicensesTable licenses={[VALID, EXCLUSIVE_EXPIRED, REVOKED]} />,
  );
  const wide = container.querySelector("[data-table-wide]") as HTMLElement;
  const stacked = container.querySelector(
    "[data-table-stacked]",
  ) as HTMLElement;
  return {
    stacked,
    /** The table's body rows, after its header row. */
    rows: within(wide).getAllByRole("row").slice(1),
  };
}

const cellsOf = (row: HTMLElement) =>
  [...row.querySelectorAll("td")] as HTMLElement[];

describe("LicensesTable (S22; 05 §6.10; owner answer Q-186)", () => {
  it("prints the prompt's columns, the payout line under what the creator got", () => {
    const { rows } = renderTable();
    expect(cellsOf(rows[0]).map((td) => td.textContent)).toEqual([
      "CL-7K3M-9QXA",
      "Daily Laughs Media LLC",
      "First snow",
      "Paid social ads · 1 year · Worldwide",
      "15 Oct 2026",
      "CA$1,575.00Paid out",
      "Valid",
      "",
      "Downloaded 2 times",
      "Details",
      "View public record",
    ]);
    expect(within(rows[1]).getByText("Payout pending")).toBeTruthy();
    expect(within(rows[1]).getByText("CA$4,725.00")).toBeTruthy();
  });

  it.each([
    { row: 0, label: "Valid", token: "bg-cleared" },
    { row: 1, label: "Expired", token: "bg-fill" },
    { row: 2, label: "Revoked", token: "bg-danger-tint" },
  ])("shows $label as its status pill", ({ row, label, token }) => {
    const { rows } = renderTable();
    const pill = within(cellsOf(rows[row])[6]).getByText(label);
    expect(pill.className).toContain(token);
  });

  it.each([
    [true, "Revoked · refunded"],
    [false, "Revoked"],
  ] as const)(
    "a revoked license whose buyer was refunded (%s) reads %s in danger (01 J9.8)",
    (refunded, label) => {
      const { container } = render(
        <LicensesTable licenses={[{ ...REFUNDED, refunded }]} />,
      );
      const wide = container.querySelector("[data-table-wide]") as HTMLElement;
      const [row] = within(wide).getAllByRole("row").slice(1);
      const pill = within(cellsOf(row as HTMLElement)[6]).getByText(label, {
        exact: true,
      });
      expect(pill.className).toContain("bg-danger-tint");
    },
  );

  it("reads Taken back in place of Paid out once a revoke took the payout back (Q-209)", () => {
    const { container } = render(<LicensesTable licenses={[REFUNDED]} />);
    const wide = container.querySelector("[data-table-wide]") as HTMLElement;
    const [row] = within(wide).getAllByRole("row").slice(1);
    const youGot = cellsOf(row as HTMLElement)[5];
    expect(youGot?.textContent).toBe("CA$1,575.00Taken back");
    expect(
      within(youGot as HTMLElement).getByText("Taken back").className,
    ).toContain("text-ink-2");
  });

  it("puts «Exclusive» beside an exclusive license's status, and on no other row", () => {
    const { rows } = renderTable();
    const status = cellsOf(rows[1])[6];
    const tag = within(status).getByText("Exclusive");
    expect(tag.className).toContain("bg-fill");
    expect(tag.previousElementSibling?.textContent).toBe("Expired");
    for (const row of [rows[0], rows[2]]) {
      expect(within(row).queryByText("Exclusive")).toBeNull();
    }
  });

  it("counts the downloads, in the singular for one and not at all for none", () => {
    const { rows, stacked } = renderTable();
    expect(cellsOf(rows[1])[8].textContent).toBe("Downloaded 1 time");
    expect(cellsOf(rows[2])[8].textContent).toBe("");
    const revoked = within(stacked).getAllByRole("listitem")[2];
    expect(
      [...revoked.querySelectorAll("dt")].map((dt) => dt.textContent),
    ).not.toContain("Downloads");
  });

  it("links each row to its page (Details, P22f) and its public record, its only links", () => {
    const { rows } = renderTable();
    rows.forEach((row, i) => {
      const license = [VALID, EXCLUSIVE_EXPIRED, REVOKED][i];
      const links = within(row).getAllByRole("link");
      expect(links.map((a) => a.textContent)).toEqual([
        "Details",
        "View public record",
      ]);
      expect(links[0].getAttribute("href")).toBe(
        `/dashboard/licenses/${license.id}`,
      );
      expect(links[1].getAttribute("href")).toBe(`/verify/${license.code}`);
    });
  });

  it("gives a chain's current term its Renewal pill and status line, in the column and the stacked row (07 D127, D134, D146)", () => {
    const chain: CreatorLicense = {
      ...VALID,
      exclusive: true,
      renewal: {
        pill: { label: "Auto-renew off", tone: "neutral", dot: "hollow" },
        statusLine: "Ends on 20 Nov 2027 · Auto-renewal off",
      },
    };
    const { container } = render(<LicensesTable licenses={[chain, REVOKED]} />);
    const wide = container.querySelector("[data-table-wide]") as HTMLElement;
    const [first, second] = within(wide).getAllByRole("row").slice(1);
    expect(cellsOf(first as HTMLElement)[7]?.textContent).toBe(
      "Auto-renew offEnds on 20 Nov 2027 · Auto-renewal off",
    );
    expect(cellsOf(second as HTMLElement)[7]?.textContent).toBe("");
    const stacked = container.querySelector(
      "[data-table-stacked]",
    ) as HTMLElement;
    const [chainRow, revokedRow] = within(stacked).getAllByRole("listitem");
    const labels = (li: HTMLElement | undefined) =>
      [...(li?.querySelectorAll("dt") ?? [])].map((dt) => dt.textContent);
    expect(labels(chainRow)).toContain("Renewal");
    expect(labels(revokedRow)).not.toContain("Renewal");
  });

  it("gives each term its own row: a paid renewal term reads «Upcoming» and Starts on {date}, with the chain's Renewal cell (P22e)", () => {
    const running: CreatorLicense = { ...VALID, exclusive: true };
    const next: CreatorLicense = {
      ...VALID,
      id: "3b2c1d0e-9f8a-4b7c-8d6e-5f4a3b2c1d0e",
      code: "CL-H2QW-8MZT",
      status: "upcoming",
      exclusive: true,
      issuedAt: "2027-10-15T07:34:00.000Z",
      startsAt: "2027-10-15T14:32:00.000Z",
      renewal: {
        pill: { label: "Auto-renew on · renews 15 Oct 2028", tone: "neutral" },
        statusLine: null,
      },
    };
    const { container } = render(<LicensesTable licenses={[next, running]} />);
    const wide = container.querySelector("[data-table-wide]") as HTMLElement;
    const [first, second] = within(wide).getAllByRole("row").slice(1);
    expect(first?.textContent).toContain("Upcoming");
    expect(first?.textContent).toContain("Starts on 15 Oct 2027");
    expect(first?.textContent).toContain("Auto-renew on · renews 15 Oct 2028");
    expect(second?.textContent).not.toContain("Starts on");
    expect(second?.textContent).not.toContain("Auto-renew");
  });
});
