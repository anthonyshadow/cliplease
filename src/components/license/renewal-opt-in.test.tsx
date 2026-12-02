// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RenewableTermKey } from "@/lib/domain/values";
import { AGREED_PRICE } from "../../../tests/helpers/renewal-view-fixtures";
import { RenewalOptIn } from "./renewal-opt-in";

afterEach(cleanup);

/** Rendered Fri 20 Nov 2026 at 15:00 UTC, as in 05's frames. */
const RENDERED_AT = "2026-11-20T15:00:00.000Z";

const show = (
  termKey: RenewableTermKey,
  { checked = false, onCheckedChange = vi.fn() } = {},
) =>
  render(
    <RenewalOptIn
      termKey={termKey}
      price={AGREED_PRICE}
      termStartsAt={RENDERED_AT}
      checked={checked}
      onCheckedChange={onCheckedChange}
    >
      {checked ? <p>the code step</p> : null}
    </RenewalOptIn>,
  );

const box = () => screen.getByRole("checkbox");
const disclosure = () => {
  const id = box().getAttribute("aria-describedby");
  const text = id ? document.getElementById(id) : null;
  if (!text) throw new Error("the box describes nothing");
  return text;
};

describe("RenewalOptIn (04 §9.36; 07 D114, D134, D142)", () => {
  it.each<[RenewableTermKey, string]>([
    ["d30", "Renew automatically every 30 days"],
    ["m6", "Renew automatically every 6 months"],
    ["y1", "Renew automatically every year"],
  ])("labels the %s box by its interval, unticked", (termKey, label) => {
    show(termKey);
    expect(screen.getByRole("checkbox", { name: label })).toBe(box());
    expect(box().getAttribute("aria-checked")).toBe("false");
  });

  it("1 year: the live amounts, the estimated end as the renewal date, every year and three reminders", () => {
    show("y1");
    const text = disclosure().textContent;
    expect(text).toContain(
      "We'll charge this card CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50) on 20 Nov 2027, the day this term ends, and every year after that",
    );
    expect(text).toContain(
      "We email you 30 days, 7 days and 48 hours before each renewal.",
    );
    expect(text).toContain("your license stays valid until 20 Nov 2027.");
    expect(text).toMatch(/Renewal terms$/);
  });

  it("30 days: on 20 Dec 2026, every 30 days, and two reminders", () => {
    show("d30");
    const text = disclosure().textContent;
    expect(text).toContain("on 20 Dec 2026, the day this term ends");
    expect(text).toContain("and every 30 days after that");
    expect(text).toContain(
      "We email you 7 days and 48 hours before each renewal.",
    );
    expect(text).toContain("valid until 20 Dec 2026.");
  });

  it("links the renewal terms in a new tab, named for it", () => {
    show("y1");
    const link = screen.getByRole("link", {
      name: "Renewal terms (opens in a new tab)",
    });
    expect(link.getAttribute("href")).toBe("/legal/terms#auto-renewal");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(disclosure().contains(link)).toBe(true);
  });

  it("reports a tick and an untick, and shows its children only while ticked", () => {
    const onCheckedChange = vi.fn();
    const { unmount } = show("y1", { onCheckedChange });
    expect(screen.queryByText("the code step")).toBeNull();
    fireEvent.click(box());
    expect(onCheckedChange).toHaveBeenLastCalledWith(true);
    unmount();
    show("y1", { checked: true, onCheckedChange });
    expect(screen.getByText("the code step")).toBeTruthy();
    fireEvent.click(box());
    expect(onCheckedChange).toHaveBeenLastCalledWith(false);
  });

  it("prints the same date in any zone: the render time's UTC day", () => {
    // 23:30 UTC is already the next day east of UTC, and 00:30 UTC the day before west of it.
    render(
      <RenewalOptIn
        termKey="y1"
        price={AGREED_PRICE}
        termStartsAt="2026-11-20T23:30:00.000Z"
        checked={false}
        onCheckedChange={vi.fn()}
      />,
    );
    expect(disclosure().textContent).toContain("on 20 Nov 2027,");
  });
});
