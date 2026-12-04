// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PayNowForm } from "./pay-now-form";

// Pay now · {total} (04 §9.37 payment_needed; P25d Verify): the label carries the total, so its figures are tabular.

afterEach(cleanup);

describe("PayNowForm", () => {
  it("draws Pay now · CA$5,197.50 with tabular figures, the close line under it", () => {
    render(<PayNowForm action={async () => null} total="CA$5,197.50" />);
    const button = screen.getByRole("button", {
      name: "Pay now · CA$5,197.50",
    });
    expect(button.className).toContain("tabular-nums");
    expect(
      screen.getByText("Renewal closes 30 minutes before your license ends."),
    ).toBeTruthy();
  });
});
