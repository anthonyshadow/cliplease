// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Toaster } from "@/components/ui/toast";
import { formatDeadline } from "@/lib/format";
import {
  approveOutcome,
  declineOutcome,
  type RowOutcome,
} from "@/lib/licensing/inbox";
import type {
  ApproveResult,
  CreatorRequest,
  DeclineResult,
} from "@/lib/licensing/request-dto";
import {
  holdAnswer,
  pressApprove,
  pressDecline,
  WAITING_EXCLUSIVE_LINE,
  WAITING_EXCLUSIVE_REQUEST,
  WAITING_REQUEST,
} from "../../../tests/helpers/inbox-fixtures";
import { BARE_DOLLAR } from "../../../tests/helpers/money";
import { latestToast } from "../../../tests/helpers/sheet-dom";
import { InboxList } from "./inbox-list";
import { InboxRow } from "./inbox-row";
import { RequestFacts } from "./request-facts";

const mocks = vi.hoisted(() => ({
  approveRequest: vi.fn(),
  declineRequest: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
}));
vi.mock("@/app/(dashboard)/dashboard/actions", () => ({
  approveRequest: mocks.approveRequest,
  declineRequest: mocks.declineRequest,
}));
vi.mock("next/navigation", async (actual) => ({
  ...(await actual<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: mocks.refresh, push: mocks.push }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** The action answering `result` (the domain's, as data). */
const answers = (result: ApproveResult) =>
  mocks.approveRequest.mockResolvedValue({ ok: true, data: result });
const declineAnswers = (result: DeclineResult) =>
  mocks.declineRequest.mockResolvedValue({ ok: true, data: result });

const waiting = WAITING_REQUEST;
const other: CreatorRequest = {
  ...waiting,
  id: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  licenseeName: "Second Buyer Inc.",
};
const EXPIRES_AT = waiting.expiresAt as string;
const viewerDeadline = formatDeadline(
  new Date(EXPIRES_AT),
  Intl.DateTimeFormat().resolvedOptions().timeZone,
);

const inList = (request: CreatorRequest) =>
  render(
    <ul>
      <InboxRow request={request} />
    </ul>,
  );

/** The list's first row (never the first `li`: the Toaster lists its toasts as `li`s too). */
const firstRow = (container: HTMLElement) =>
  container.querySelector("[data-inbox-row]") as HTMLElement;

/** The facts as label → value. */
function factsOf(container: HTMLElement) {
  const out: Record<string, string> = {};
  for (const dt of container.querySelectorAll("dt")) {
    out[dt.textContent ?? ""] = dt.nextElementSibling?.textContent ?? "";
  }
  return out;
}

describe("InboxRow (04 §9.11; 05 §6.3)", () => {
  it("shows a waiting request's licensee, scope, title with what the creator gets, a countdown and Details", () => {
    const { container } = inList(waiting);
    const row = within(firstRow(container));
    expect(row.getByText("Daily Laughs Media LLC")).toBeTruthy();
    expect(row.getByText("Paid social ads · 1 year · Worldwide")).toBeTruthy();
    expect(row.getByText("First snow · You get CA$1,575.00")).toBeTruthy();
    expect(container.querySelector("time")?.getAttribute("datetime")).toBe(
      EXPIRES_AT,
    );
    // Once per tier (the other copy hidden by CSS, which jsdom doesn't load).
    expect(row.getAllByRole("button", { name: "Details" })).toHaveLength(2);
    expect(row.getByRole("button", { name: "Decline" })).toBeTruthy();
    expect(row.getByRole("button", { name: "Approve" })).toBeTruthy();
  });

  it("puts Decline (secondary) before Approve (primary), between the two tiers' Details (04 §9.11; 07 D146)", () => {
    inList(waiting);
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((b) => b.getAttribute("data-variant"))).toEqual([
      "tertiary",
      "secondary",
      "primary",
      "tertiary",
    ]);
    expect(buttons[1]).toBe(screen.getByRole("button", { name: "Decline" }));
    expect(buttons[2]).toBe(screen.getByRole("button", { name: "Approve" }));
  });

  it("shows an overdue request its expiry hasn't stored yet as Expired: no sentence, no You get, no actions, Details kept (owner answer Q-142 a)", () => {
    const { container } = inList({ ...waiting, displayStatus: "expired" });
    const row = within(firstRow(container));
    expect(row.getByText("Expired")).toBeTruthy();
    expect(container.querySelector("time")).toBeNull();
    expect(row.queryByText(/wasn't charged/)).toBeNull();
    expect(row.getByText("Paid social ads · 1 year · Worldwide")).toBeTruthy();
    expect(row.getByText("First snow · CA$1,575.00")).toBeTruthy();
    expect(row.queryByRole("button", { name: "Decline" })).toBeNull();
    expect(row.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(row.getAllByRole("button", { name: "Details" })).toHaveLength(1);
  });

  it("reads Processing… for a claimed request, with no countdown and no Approve or Decline (07 D26)", () => {
    const { container } = inList({ ...waiting, displayStatus: "processing" });
    expect(screen.getByText("Processing…")).toBeTruthy();
    expect(container.querySelector("time")).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
  });

  it("shows a History row's price without 'You get', its pill, its code and no Details", () => {
    inList({
      ...waiting,
      status: "approved",
      displayStatus: "approved",
      licenseCode: "CL-7K3M-9QXA",
    });
    expect(screen.getByText("First snow · CA$1,575.00")).toBeTruthy();
    expect(screen.queryByText(/You get/)).toBeNull();
    expect(
      screen.queryByText("Paid social ads · 1 year · Worldwide"),
    ).toBeNull();
    expect(screen.getByText("Approved")).toBeTruthy();
    expect(screen.getByText("CL-7K3M-9QXA")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
  });

  it("shows an expired request's line with its deadline", () => {
    inList({ ...waiting, status: "expired", displayStatus: "expired" });
    expect(screen.getByText("Expired")).toBeTruthy();
    expect(
      screen.getByText(
        `Expired. No answer by ${viewerDeadline}. The buyer wasn't charged.`,
      ),
    ).toBeTruthy();
  });
});

describe("InboxRow's exclusive tag and line (04 §11.5; 07 D111; AD-72)", () => {
  const exclusive = WAITING_EXCLUSIVE_REQUEST;
  const CONFLICT_LINE =
    "This video now has an exclusive license, so this request was declined. The buyer wasn't charged.";
  /** The row of `request`, with an action's `outcome` if it has one. */
  function rowOf(request: CreatorRequest, outcome?: RowOutcome) {
    const { container } = render(
      <ul>
        <InboxRow request={request} outcome={outcome} />
      </ul>,
    );
    return firstRow(container);
  }
  const statusOf = (row: HTMLElement) =>
    row.querySelector("[data-row-status]") as HTMLElement;
  const decided = (status: "approved" | "declined" | "expired") => ({
    ...exclusive,
    status,
    displayStatus: status,
    approveEndsAt: null,
  });

  it("a waiting exclusive row: the neutral pill beside the name, its scope, and the line directly under it, informing", () => {
    const row = rowOf(exclusive);
    const pill = within(row).getByText("Exclusive");
    const name = row.querySelector("[data-licensee]") as HTMLElement;
    // A sibling of the name, never inside it: the Inbox's list reads the name alone.
    expect(pill.parentElement).toBe(name.parentElement);
    expect(pill.previousElementSibling).toBe(name);
    expect(name.textContent).toBe("Daily Laughs Media LLC");
    expect(pill.className).toContain("bg-fill");
    expect(pill.querySelector("[aria-hidden]")).toBeNull();
    expect(pill.closest("[data-row-status]")).toBeNull();

    const scope = within(row).getByText(
      "Exclusive · Paid social ads · 1 year · Worldwide",
    );
    const line = within(row).getByText(WAITING_EXCLUSIVE_LINE);
    expect(line.previousElementSibling).toBe(scope);
    expect(line.className).toBe("text-footnote text-ink wrap-anywhere");
    expect(line.querySelector("svg")).toBeNull();
  });

  it.each([
    ["an overdue row", { ...exclusive, displayStatus: "expired" }, "Expired"],
    [
      "a claimed row",
      { ...exclusive, displayStatus: "processing" },
      "Processing…",
    ],
  ] as const)(
    "%s keeps the pill by its name, and drops the line with the buttons",
    (_, request, status) => {
      const row = rowOf(request);
      expect(within(statusOf(row)).getByText(status)).toBeTruthy();
      expect(
        within(row).getByText("Exclusive").closest("[data-row-status]"),
      ).toBe(null);
      expect(within(row).queryByText(WAITING_EXCLUSIVE_LINE)).toBeNull();
    },
  );

  it.each([
    ["approved", decided("approved"), "Approved"],
    ["declined", decided("declined"), "Declined"],
    ["expired", decided("expired"), "Expired"],
    [
      "held after an approval",
      exclusive,
      "Approved",
      approveOutcome({ ok: true, licenseCode: "CL-7K3M-9QXA" }, exclusive),
    ],
    [
      "held after a decline",
      exclusive,
      "Declined",
      declineOutcome({ ok: true }),
    ],
  ] as const)(
    "a row %s has the pill beside its status, and no line",
    (_, request, status, outcome?: RowOutcome) => {
      const row = rowOf(request, outcome);
      const pill = within(row).getByText("Exclusive");
      expect(pill.parentElement).toBe(statusOf(row));
      expect(within(statusOf(row)).getByText(status)).toBeTruthy();
      expect(within(row).queryByText(WAITING_EXCLUSIVE_LINE)).toBeNull();
    },
  );

  it("a row held after an exclusive conflict: the Declined pill and the Exclusive tag in its status, the line where the actions were, no seal (07 D111)", () => {
    const row = rowOf(
      WAITING_REQUEST,
      approveOutcome(
        { ok: false, reason: "exclusive_conflict", status: "declined" },
        WAITING_REQUEST,
      ),
    );
    expect(within(statusOf(row)).getByText("Declined")).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(within(row).queryByRole("button", { name: "Decline" })).toBeNull();
    expect(within(row).getAllByText(CONFLICT_LINE)).toHaveLength(1);
    const price = within(row).getByText("First snow · CA$1,575.00");
    expect(price.querySelector("svg")).toBeNull();
    expect(within(row).queryByText(/You get/)).toBeNull();
    expect(within(row).queryAllByRole("button")).toHaveLength(0);
    const held = rowOf(
      exclusive,
      approveOutcome(
        { ok: false, reason: "exclusive_conflict", status: "declined" },
        exclusive,
      ),
    );
    expect(within(held).getByText("Exclusive").parentElement).toBe(
      statusOf(held),
    );
  });

  it("a History row declined for an exclusive conflict says why, once", () => {
    const row = rowOf({
      ...decided("declined"),
      statusReason: "exclusive_conflict",
    });
    expect(within(statusOf(row)).getByText("Declined")).toBeTruthy();
    expect(within(row).getAllByText(CONFLICT_LINE)).toHaveLength(1);
    expect(within(row).getByText("Exclusive").parentElement).toBe(
      statusOf(row),
    );
  });

  it.each([
    ["waiting", WAITING_REQUEST],
    [
      "approved",
      {
        ...WAITING_REQUEST,
        status: "approved",
        displayStatus: "approved",
      },
    ],
  ] as const)("a standard %s row shows neither", (_, request) => {
    const row = rowOf(request);
    expect(within(row).queryByText("Exclusive")).toBeNull();
    expect(within(row).queryByText(/^Exclusive request/)).toBeNull();
  });
});

describe("InboxRow's Renewed row (04 §9.11; 07 D127; P22e)", () => {
  const renewed: CreatorRequest = {
    ...waiting,
    renewal: true,
    exclusive: true,
    status: "approved",
    displayStatus: "approved",
    scope: "Exclusive · Paid social ads · 1 year · Worldwide",
    licensePriceCents: 472500,
    amountTotalCents: 519750,
    licenseCode: "CL-H2QW-8MZT",
    licenseId: "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f",
    transferStatus: "succeeded",
    transferAmountCents: 472500,
    transferCurrency: "cad",
  };

  it("reads {title} · Renewed · You get {price}, with its scope, the Exclusive and Approved pills, the new code, View license (its page, P22f) and Paid out", () => {
    const { container } = inList(renewed);
    const row = within(firstRow(container));
    expect(
      row.getByText("First snow · Renewed · You get CA$4,725.00"),
    ).toBeTruthy();
    expect(
      row.getByText("Exclusive · Paid social ads · 1 year · Worldwide"),
    ).toBeTruthy();
    expect(row.getByText("Exclusive")).toBeTruthy();
    expect(row.getByText("Approved")).toBeTruthy();
    expect(row.getByText("CL-H2QW-8MZT")).toBeTruthy();
    expect(
      row.getByRole("link", { name: "View license" }).getAttribute("href"),
    ).toBe("/dashboard/licenses/7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f");
    expect(row.getByText("Paid out")).toBeTruthy();
    expect(row.queryByRole("button")).toBeNull();
    expect(firstRow(container).textContent).not.toMatch(BARE_DOLLAR);
  });
});

describe("InboxRow's payout line (04 §9.11, §11.5; 07 D75; owner answer Q-146 a)", () => {
  const approved: CreatorRequest = {
    ...waiting,
    status: "approved",
    displayStatus: "approved",
    licenseCode: "CL-7K3M-9QXA",
  };
  const transfer = {
    transferAmountCents: 157500,
    transferCurrency: "cad",
  } as const;

  it.each([
    {
      transferStatus: "succeeded",
      text: "Paid out",
      token: "text-cleared-text",
    },
    {
      transferStatus: "pending",
      text: "Payout pending",
      token: "text-ink-2",
    },
    {
      transferStatus: "failed",
      text: "Finish your payout setup to receive CA$1,575.00.",
      token: "text-awaiting-text",
    },
  ] as const)(
    "reads '$text' for a $transferStatus transfer, in the row's text column",
    ({ transferStatus, text, token }) => {
      const { container } = inList({
        ...approved,
        ...transfer,
        transferStatus,
      });
      const row = within(firstRow(container));
      const line = row.getByText(text);
      expect(line.className).toContain("text-footnote");
      expect(line.className).toContain(token);
      // Under the title's line, never in the pill's auto-width column.
      expect(line.parentElement).toBe(
        row.getByText("First snow · CA$1,575.00").parentElement,
      );
      expect(line.closest("[data-row-status]")).toBeNull();
      expect(row.getByText("CL-7K3M-9QXA")).toBeTruthy();
      // History keeps P18's layout: the code beside the pill, never "License {code} issued".
      expect(row.queryByText(/^License .* issued$/)).toBeNull();
    },
  );

  it("reads 'Taken back' in the History row once a revoke took the payout back (owner answer Q-209)", () => {
    const { container } = inList({
      ...approved,
      ...transfer,
      transferStatus: "succeeded",
      takenBack: true,
    });
    const row = within(firstRow(container));
    const line = row.getByText("Taken back");
    expect(line.className).toContain("text-footnote");
    expect(line.className).toContain("text-ink-2");
    expect(line.parentElement).toBe(
      row.getByText("First snow · CA$1,575.00").parentElement,
    );
    expect(row.queryByText("Paid out")).toBeNull();
  });

  it("still reads 'Paid out' while the take-back hasn't gone through", () => {
    const { container } = inList({
      ...approved,
      ...transfer,
      transferStatus: "succeeded",
      takenBack: false,
    });
    const row = within(firstRow(container));
    expect(row.getByText("Paid out").className).toContain("text-cleared-text");
    expect(row.queryByText("Taken back")).toBeNull();
  });

  it.each<{ name: string; request: CreatorRequest }>([
    { name: "an approved request with no transfer row", request: approved },
    {
      name: "a canceled transfer",
      request: { ...approved, ...transfer, transferStatus: "canceled" },
    },
    { name: "a waiting request", request: waiting },
  ])("has no payout line for $name", ({ request }) => {
    inList(request);
    expect(
      screen.queryByText(/Paid out|Payout pending|setup to receive/),
    ).toBeNull();
  });
});

describe("InboxRow's View license link (04 §10.3, §11.5; 05 §6.3 callouts 10, 12)", () => {
  const issued = { ok: true, licenseCode: "CL-7K3M-9QXA" } as const;
  const viewLicense = (scope: HTMLElement) =>
    within(scope).getByRole("link", { name: "View license" });

  it("follows a held row's issued line, which keeps the sentence in an element of its own", () => {
    const { container } = render(
      <ul>
        <InboxRow request={waiting} outcome={approveOutcome(issued, waiting)} />
      </ul>,
    );
    const sentence = screen.getByText("License CL-7K3M-9QXA issued");
    const line = sentence.parentElement as HTMLElement;
    expect(line.textContent).toBe("License CL-7K3M-9QXA issued · View license");
    expect(viewLicense(line).getAttribute("href")).toBe("/dashboard/licenses");
    expect(within(firstRow(container)).getAllByRole("link")).toHaveLength(1);
  });

  it("follows an approved History row's code, beside the pill", () => {
    const { container } = inList({
      ...waiting,
      status: "approved",
      displayStatus: "approved",
      licenseCode: "CL-7K3M-9QXA",
    });
    const status = firstRow(container).querySelector(
      "[data-row-status]",
    ) as HTMLElement;
    const link = viewLicense(status);
    expect(link.getAttribute("href")).toBe("/dashboard/licenses");
    expect(link.previousElementSibling?.textContent).toBe("CL-7K3M-9QXA");
  });

  it.each([
    { name: "a waiting row", request: waiting },
    {
      name: "a declined History row",
      request: {
        ...waiting,
        status: "declined",
        displayStatus: "declined",
        statusReason: "creator",
      },
    },
  ] as const)("isn't on $name", ({ request }) => {
    const { container } = inList(request);
    expect(
      within(firstRow(container)).queryByRole("link", {
        name: "View license",
      }),
    ).toBeNull();
  });
});

describe("InboxRow's auto-approve states (04 §9.11, §11.5; 05 §6.3 callouts 12, 17; 07 D81)", () => {
  const fellBack: CreatorRequest = {
    ...waiting,
    autoApproveFallbackAt: "2026-10-27T19:20:00.000Z",
  };
  const fellBackLine = `Auto-approve couldn't finish. Tap Approve before ${viewerDeadline}.`;

  it("shows a fallen-back request's awaiting line under the title's line, with the deadline once mounted, and both buttons", () => {
    const server = document.createElement("div");
    server.innerHTML = renderToString(
      <ul>
        <InboxRow request={fellBack} />
      </ul>,
    );
    expect(
      within(server).getByText("Auto-approve couldn't finish."),
    ).toBeTruthy();
    const { container } = inList(fellBack);
    const row = within(firstRow(container));
    const line = row.getByText(fellBackLine);
    expect(line.className).toContain("text-footnote");
    expect(line.className).toContain("text-awaiting-text");
    expect(line.previousElementSibling).toBe(
      row.getByText("First snow · You get CA$1,575.00"),
    );
    expect(line.closest("[data-row-status]")).toBeNull();
    expect(row.getByRole("button", { name: "Decline" })).toBeTruthy();
    expect(row.getByRole("button", { name: "Approve" })).toBeTruthy();
  });

  it("notes an auto-approved History row with 'Auto-approved' before its payout line", () => {
    const { container } = inList({
      ...waiting,
      status: "approved",
      displayStatus: "approved",
      licenseCode: "CL-7K3M-9QXA",
      autoApproved: true,
      transferStatus: "succeeded",
      transferAmountCents: 157500,
      transferCurrency: "cad",
    });
    const row = within(firstRow(container));
    const note = row.getByText("Auto-approved");
    expect(note.className).toContain("text-footnote");
    expect(note.className).toContain("text-ink-2");
    expect(note.previousElementSibling).toBe(
      row.getByText("First snow · CA$1,575.00"),
    );
    expect(
      note.compareDocumentPosition(row.getByText("Paid out")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(row.getByText("Approved")).toBeTruthy();
  });

  it("reads Processing… with no countdown, no buttons and no line while auto-approve runs (05 §6.3 'Auto-approving')", () => {
    const { container } = inList({ ...waiting, displayStatus: "processing" });
    const row = within(firstRow(container));
    expect(row.getByText("Processing…")).toBeTruthy();
    expect(container.querySelector("time")).toBeNull();
    expect(row.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(row.queryByRole("button", { name: "Decline" })).toBeNull();
    expect(row.queryByText(/Auto-approve/)).toBeNull();
  });

  it("drops the fallback line once the row holds an Approve tap's outcome", async () => {
    answers({ ok: true, licenseCode: "CL-7K3M-9QXA" });
    const view = render(<InboxList rows={[fellBack]} empty={null} />);
    expect(screen.getByText(fellBackLine)).toBeTruthy();
    await pressApprove(firstRow(view.container));
    expect(screen.getByText("License CL-7K3M-9QXA issued")).toBeTruthy();
    expect(screen.queryByText(/Auto-approve couldn't finish/)).toBeNull();
  });
});

describe("InboxRow after Approve (05 §6.3 States; 04 §10.3)", () => {
  it("keeps an approved row's waiting layout with the Approved pill, the seal before You get and the code line", () => {
    const { container } = render(
      <ul>
        <InboxRow
          request={waiting}
          outcome={approveOutcome(
            { ok: true, licenseCode: "CL-7K3M-9QXA" },
            waiting,
          )}
        />
      </ul>,
    );
    expect(
      screen.getByText("Paid social ads · 1 year · Worldwide"),
    ).toBeTruthy();
    const youGet = screen.getByText("First snow · You get CA$1,575.00");
    expect(youGet.querySelector("svg")?.getAttribute("width")).toBe("16");
    expect(screen.getByText("Approved")).toBeTruthy();
    expect(screen.getByText("License CL-7K3M-9QXA issued")).toBeTruthy();
    expect(container.querySelector("time")).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
  });

  it("settles a late tap with the Expired pill and says only that it expired (07 D25; Q-142 a)", () => {
    const { container } = render(
      <ul>
        <InboxRow
          request={waiting}
          outcome={approveOutcome(
            { ok: false, reason: "expired", status: "awaiting_approval" },
            waiting,
          )}
        />
      </ul>,
    );
    expect(container.querySelector("time")).toBeNull();
    expect(screen.getByText("Expired")).toBeTruthy();
    expect(screen.getByText("This request expired.")).toBeTruthy();
    expect(screen.queryByText(/wasn't charged/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("calls Approve once with the request, then shows retry's line, describes the focused status with it, and enables Approve again", async () => {
    answers({ ok: false, reason: "retry", status: "awaiting_approval" });
    const { container } = inList(waiting);
    await pressApprove();
    expect(mocks.approveRequest).toHaveBeenCalledWith({
      requestId: waiting.id,
    });
    const line = screen.getByText(
      "Couldn't reach the payment service. Try again.",
    );
    const status = container.querySelector("[data-row-status]");
    expect(document.activeElement).toBe(status);
    expect(status?.getAttribute("aria-describedby")).toBe(line.id);
    expect(
      (screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("links payout setup and names the deadline when payouts aren't active (01 J8.3)", async () => {
    answers({
      ok: false,
      reason: "payouts_not_active",
      status: "awaiting_approval",
    });
    inList(waiting);
    await pressApprove();
    expect(
      screen.getByText(
        `Finish payout setup to approve. This request stays open until ${viewerDeadline}.`,
      ),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Set up payouts" }).getAttribute("href"),
    ).toBe("/dashboard/settings#payouts");
  });

  it("drops a line that left the row live once the row no longer waits: Expired or Processing… (Q-142 a)", async () => {
    answers({
      ok: false,
      reason: "payouts_not_active",
      status: "awaiting_approval",
    });
    const { container, rerender } = inList(waiting);
    await pressApprove();
    expect(screen.getByRole("link", { name: "Set up payouts" })).toBeTruthy();
    for (const displayStatus of ["expired", "processing"] as const) {
      rerender(
        <ul>
          <InboxRow request={{ ...waiting, displayStatus }} />
        </ul>,
      );
      expect(screen.queryByText(/Finish payout setup/)).toBeNull();
      expect(screen.queryByRole("link", { name: "Set up payouts" })).toBeNull();
      expect(
        container
          .querySelector("[data-row-status]")
          ?.getAttribute("aria-describedby"),
      ).toBeNull();
    }
  });

  it("names the support address when the original is missing (P18 Q1)", async () => {
    answers({
      ok: false,
      reason: "original_missing",
      status: "awaiting_approval",
    });
    inList(waiting);
    await pressApprove();
    expect(
      screen
        .getByRole("link", { name: "support@example.com" })
        .getAttribute("href"),
    ).toBe("mailto:support@example.com");
  });
});

describe("InboxRow after Decline (05 §6.3 States; 01 J8.4)", () => {
  /** The row's status, which takes the focus after a result. */
  const statusOf = (row: HTMLElement) =>
    row.querySelector("[data-row-status]") as HTMLElement;

  it("keeps a declined row's scope, prints its price without 'You get' or the seal, and shows the Declined pill and the line", () => {
    const { container } = render(
      <ul>
        <InboxRow request={waiting} outcome={declineOutcome({ ok: true })} />
      </ul>,
    );
    expect(
      screen.getByText("Paid social ads · 1 year · Worldwide"),
    ).toBeTruthy();
    const price = screen.getByText("First snow · CA$1,575.00");
    expect(price.querySelector("svg")).toBeNull();
    expect(screen.queryByText(/You get/)).toBeNull();
    expect(screen.getByText("Declined")).toBeTruthy();
    expect(
      screen.getByText("Declined. The buyer wasn't charged."),
    ).toBeTruthy();
    expect(container.querySelector("time")).toBeNull();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("disables Approve while Declining…, and Decline while Approving… (04 §9.11, §10.3)", async () => {
    inList(waiting);
    const decline = screen.getByRole("button", {
      name: "Decline",
    }) as HTMLButtonElement;
    const approve = screen.getByRole("button", {
      name: "Approve",
    }) as HTMLButtonElement;

    const declineAnswer = holdAnswer(mocks.declineRequest);
    act(() => {
      fireEvent.click(decline);
    });
    expect(decline.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("button", { name: /Declining…/ })).toBe(decline);
    expect(approve.disabled).toBe(true);
    await declineAnswer({
      ok: false,
      reason: "retry",
      status: "awaiting_approval",
    });
    expect(decline.getAttribute("aria-busy")).toBeNull();
    expect(approve.disabled).toBe(false);

    const approveAnswer = holdAnswer(mocks.approveRequest);
    act(() => {
      fireEvent.click(approve);
    });
    expect(approve.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("button", { name: /Approving…/ })).toBe(approve);
    expect(decline.disabled).toBe(true);
    await approveAnswer({
      ok: false,
      reason: "retry",
      status: "awaiting_approval",
    });
    expect(decline.disabled).toBe(false);
  });

  it("shows retry's line, describes the focused status with it, and enables both buttons again", async () => {
    declineAnswers({ ok: false, reason: "retry", status: "awaiting_approval" });
    const { container } = inList(waiting);
    await pressDecline();
    const line = screen.getByText(
      "Couldn't reach the payment service. Try again.",
    );
    const status = statusOf(container);
    expect(document.activeElement).toBe(status);
    expect(status.getAttribute("aria-describedby")).toBe(line.id);
    for (const name of ["Decline", "Approve"]) {
      expect(
        (screen.getByRole("button", { name }) as HTMLButtonElement).disabled,
      ).toBe(false);
    }
    expect(screen.getByText("First snow · You get CA$1,575.00")).toBeTruthy();
  });

  it("keeps the declined row in place with its line, its pill and the same sentence as a toast, then lets it go at the next focus refresh", async () => {
    declineAnswers({ ok: true });
    const view = render(
      <>
        <Toaster />
        <InboxList rows={[waiting, other]} empty={null} />
      </>,
    );
    await pressDecline(firstRow(view.container));
    expect(mocks.declineRequest).toHaveBeenCalledTimes(1);
    expect(mocks.declineRequest).toHaveBeenCalledWith({
      requestId: waiting.id,
    });
    // The server's refresh no longer lists it…
    view.rerender(
      <>
        <Toaster />
        <InboxList rows={[other]} empty={null} />
      </>,
    );
    const names = () =>
      [...view.container.querySelectorAll("[data-licensee]")].map(
        (n) => n.textContent,
      );
    expect(names()).toEqual(["Daily Laughs Media LLC", "Second Buyer Inc."]);
    const declined = firstRow(view.container);
    const row = within(declined);
    const line = row.getByText("Declined. The buyer wasn't charged.");
    expect(row.getByText("Declined")).toBeTruthy();
    expect(row.queryAllByRole("button")).toHaveLength(0);
    expect(document.activeElement).toBe(statusOf(declined));
    expect(statusOf(declined).getAttribute("aria-describedby")).toBe(line.id);
    // The polite toast says the same, without the seal (04 §9.23).
    expect(latestToast()?.textContent).toBe(
      "Declined. The buyer wasn't charged.",
    );
    expect(latestToast()?.querySelector("svg")).toBeNull();
    // …until the window takes the focus again.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(mocks.refresh).toHaveBeenCalled();
    expect(names()).toEqual(["Second Buyer Inc."]);
  });

  it("settles a decline that found the request expired with the Expired pill and the stored sentence, and no toast (owner answer Q-143 a)", async () => {
    declineAnswers({ ok: false, reason: "not_actionable", status: "expired" });
    const view = render(
      <>
        <Toaster />
        <InboxList rows={[waiting]} empty={null} />
      </>,
    );
    const before = latestToast();
    await pressDecline();
    const settled = firstRow(view.container);
    const row = within(settled);
    expect(row.getByText("Expired")).toBeTruthy();
    const line = row.getByText(
      "This request expired. The buyer wasn't charged.",
    );
    expect(row.getByText("First snow · CA$1,575.00")).toBeTruthy();
    expect(row.queryAllByRole("button")).toHaveLength(0);
    expect(document.activeElement).toBe(statusOf(settled));
    expect(statusOf(settled).getAttribute("aria-describedby")).toBe(line.id);
    expect(latestToast()).toBe(before);
  });

  it("settles a decline that lost to an approval quietly with that pill: no line, no toast (J8.8)", async () => {
    declineAnswers({ ok: false, reason: "not_actionable", status: "approved" });
    const view = render(
      <>
        <Toaster />
        <InboxList rows={[waiting]} empty={null} />
      </>,
    );
    const before = latestToast();
    await pressDecline();
    const settled = firstRow(view.container);
    const row = within(settled);
    expect(row.getByText("Approved")).toBeTruthy();
    expect(row.queryByText(/wasn't charged|Try again/)).toBeNull();
    expect(row.queryAllByRole("button")).toHaveLength(0);
    expect(statusOf(settled).hasAttribute("aria-describedby")).toBe(false);
    expect(latestToast()).toBe(before);
  });
});

describe("InboxList's settled rows (02 §4.4 rule 2; 07 D160)", () => {
  it("keeps an approved row in place after the action's refresh drops it, and lets it go at the next focus refresh", async () => {
    answers({ ok: true, licenseCode: "CL-7K3M-9QXA" });
    const view = render(
      <>
        <Toaster />
        <InboxList rows={[waiting, other]} empty={null} />
      </>,
    );
    await pressApprove(firstRow(view.container));
    // The server's refresh no longer lists it…
    view.rerender(
      <>
        <Toaster />
        <InboxList rows={[other]} empty={null} />
      </>,
    );
    const names = () =>
      [...view.container.querySelectorAll("[data-licensee]")].map(
        (n) => n.textContent,
      );
    expect(names()).toEqual(["Daily Laughs Media LLC", "Second Buyer Inc."]);
    expect(screen.getByText("License CL-7K3M-9QXA issued")).toBeTruthy();
    // The polite toast, with its seal and View license (04 §9.23, §10.3).
    const toast = within(latestToast() as HTMLElement);
    expect(
      toast.getByText(
        "Approved. CA$1,575.00 is on its way to your Stripe balance.",
      ),
    ).toBeTruthy();
    expect(latestToast()?.querySelector("svg")).not.toBeNull();
    fireEvent.click(toast.getByRole("button", { name: "View license" }));
    expect(mocks.push).toHaveBeenCalledWith("/dashboard/licenses");
    // …until the window takes the focus again.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(mocks.refresh).toHaveBeenCalled();
    expect(names()).toEqual(["Second Buyer Inc."]);
  });

  it("shows the empty state only once no row is held", async () => {
    answers({ ok: true, licenseCode: "CL-7K3M-9QXA" });
    const view = render(<InboxList rows={[waiting]} empty={<p>Empty</p>} />);
    await pressApprove();
    view.rerender(<InboxList rows={[]} empty={<p>Empty</p>} />);
    expect(screen.queryByText("Empty")).toBeNull();
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(screen.getByText("Empty")).toBeTruthy();
  });

  it("holds a row while its action runs: a refresh during Approving… changes nothing", async () => {
    const answer = holdAnswer(mocks.approveRequest);
    const view = render(<InboxList rows={[waiting, other]} empty={null} />);
    act(() => {
      fireEvent.click(
        screen.getAllByRole("button", { name: "Approve" })[0] as HTMLElement,
      );
    });
    view.rerender(<InboxList rows={[other]} empty={null} />);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(screen.getAllByText("Approving…").length).toBeGreaterThan(0);
    expect(view.container.querySelectorAll("[data-inbox-row]")).toHaveLength(2);
    await answer({ ok: false, reason: "retry", status: "awaiting_approval" });
    // Not settled: the row follows the server's rows again.
    expect(view.container.querySelectorAll("[data-inbox-row]")).toHaveLength(1);
  });
});

describe("RequestFacts (04 §9.11; owner answer Q-128 a)", () => {
  it("lists every fact while the request waits, the deadline in the viewer's zone", () => {
    const { container } = render(<RequestFacts request={waiting} />);
    expect(factsOf(container)).toEqual({
      "Licensed to": "Daily Laughs Media LLC",
      Contact: "Jordan Lee",
      "Planned use": "Instagram + TikTok ads, Q4 campaign",
      Scope: "Paid social ads · 1 year · Worldwide",
      "You get": "CA$1,575.00 (buyer pays CA$1,732.50 incl. service fee)",
      Payment: "Card on hold. Charged only if you approve.",
      "Answer by": `${viewerDeadline}. If you don't answer, the hold is released.`,
    });
  });

  it("keeps 'You get' once approved, but not the hold or the deadline", () => {
    const { container } = render(
      <RequestFacts
        request={{ ...waiting, status: "approved", displayStatus: "approved" }}
      />,
    );
    expect(Object.keys(factsOf(container))).toEqual([
      "Licensed to",
      "Contact",
      "Planned use",
      "Scope",
      "You get",
    ]);
  });

  it.each(["declined", "expired", "capture_failed"] as const)(
    "drops what the creator gets, the hold and the deadline once %s",
    (status) => {
      const { container } = render(
        <RequestFacts
          request={{ ...waiting, status, displayStatus: status }}
        />,
      );
      expect(Object.keys(factsOf(container))).toEqual([
        "Licensed to",
        "Contact",
        "Planned use",
        "Scope",
      ]);
    },
  );

  it("drops what the creator gets, the hold and the deadline once overdue, before the expiry is stored (owner answer Q-142 a)", () => {
    const { container } = render(
      <RequestFacts request={{ ...waiting, displayStatus: "expired" }} />,
    );
    expect(Object.keys(factsOf(container))).toEqual([
      "Licensed to",
      "Contact",
      "Planned use",
      "Scope",
    ]);
  });

  it("keeps every fact while a claim runs (07 D26)", () => {
    const { container } = render(
      <RequestFacts request={{ ...waiting, displayStatus: "processing" }} />,
    );
    expect(Object.keys(factsOf(container))).toContain("Answer by");
  });

  it("leaves out Planned use when the buyer gave none", () => {
    const { container } = render(
      <RequestFacts request={{ ...waiting, intendedUse: null }} />,
    );
    expect(factsOf(container)).not.toHaveProperty("Planned use");
  });

  it("adds an exclusive request's License type straight after its scope, with one ×", () => {
    const { container } = render(
      <RequestFacts request={WAITING_EXCLUSIVE_REQUEST} />,
    );
    const facts = factsOf(container);
    expect(facts.Scope).toBe(
      "Exclusive · Paid social ads · 1 year · Worldwide",
    );
    expect(facts["License type"]).toBe("Exclusive (×3.00 premium)");
    const labels = Object.keys(facts);
    expect(labels[labels.indexOf("Scope") + 1]).toBe("License type");
  });

  it("an opted-in request says auto-renewal starts once approved, after License type, only while it waits (07 D114)", () => {
    const optedIn = { ...WAITING_EXCLUSIVE_REQUEST, autoRenewOptIn: true };
    const { container, rerender } = render(<RequestFacts request={optedIn} />);
    const facts = factsOf(container);
    expect(facts.Renewal).toBe(
      "The buyer turned on auto-renewal. It starts once you approve.",
    );
    const labels = Object.keys(facts);
    expect(labels[labels.indexOf("License type") + 1]).toBe("Renewal");
    rerender(
      <RequestFacts
        request={{ ...optedIn, status: "approved", displayStatus: "approved" }}
      />,
    );
    expect(factsOf(container)).not.toHaveProperty("Renewal");
    rerender(<RequestFacts request={WAITING_EXCLUSIVE_REQUEST} />);
    expect(factsOf(container)).not.toHaveProperty("Renewal");
  });

  it("keeps it once decided, a video's own premium included", () => {
    const { container } = render(
      <RequestFacts
        request={{
          ...WAITING_EXCLUSIVE_REQUEST,
          status: "declined",
          displayStatus: "declined",
          exclusiveMultiplierBps: 20000,
          approveEndsAt: null,
        }}
      />,
    );
    expect(factsOf(container)["License type"]).toBe(
      "Exclusive (×2.00 premium)",
    );
  });

  it("gives a standard request no License type", () => {
    const { container } = render(<RequestFacts request={waiting} />);
    expect(factsOf(container)).not.toHaveProperty("License type");
  });
});
