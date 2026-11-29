// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InlineEmailCode } from "./inline-email-code";

const auth = vi.hoisted(() => ({
  send: vi.fn(),
  signIn: vi.fn(),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    emailOtp: { sendVerificationOtp: auth.send },
    signIn: { emailOtp: auth.signIn },
  },
}));

afterEach(() => {
  cleanup();
  auth.send.mockReset();
  auth.signIn.mockReset();
});

const SAM = "sam@dailylaughs.com";
const OK = { data: { success: true }, error: null };
const failed = (status: number, code?: string) => ({
  data: null,
  error: { status, code, message: "ignored" },
});

/** The page's part: one Email value, and the confirmed state InlineEmailCode reports. */
function Harness({
  initialEmail = SAM,
  sessionEmail = null,
  required = false,
  onConfirmed = () => {},
}: {
  initialEmail?: string;
  sessionEmail?: string | null;
  required?: boolean;
  onConfirmed?: (email: string) => void;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [confirmed, setConfirmed] = useState(false);
  return (
    <>
      <label>
        Details email
        <input value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <InlineEmailCode
        email={email}
        onEmailChange={setEmail}
        sessionEmail={sessionEmail}
        confirmed={confirmed}
        required={required}
        onConfirmed={(address) => {
          onConfirmed(address);
          setEmail(address);
          setConfirmed(true);
        }}
      />
    </>
  );
}

const sendButton = () => screen.getByRole("button", { name: "Send code" });
const codeField = () => screen.getByLabelText("6-digit code");
const live = () => document.querySelector("[aria-live=polite]")?.textContent;

async function sendCode() {
  auth.send.mockResolvedValueOnce(OK);
  await act(async () => {
    fireEvent.click(sendButton());
  });
  await waitFor(() => expect(document.activeElement).toBe(codeField()));
}

const typeCode = (value: string) =>
  act(async () => {
    fireEvent.change(codeField(), { target: { value } });
  });

describe("InlineEmailCode (04 §9.36, §11.2)", () => {
  it("Send: the intro, the Email field and Send code, as one group named by the intro", () => {
    render(<Harness />);
    const group = screen.getByRole("group", {
      name: "To turn on auto-renewal, confirm your email. We'll send a 6-digit code.",
    });
    expect(group.contains(sendButton())).toBe(true);
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe(
      SAM,
    );
    expect(auth.send).not.toHaveBeenCalled();
  });

  it("sends a sign-in code to the normalized address, then the Code step with the masked address and focus", async () => {
    render(<Harness initialEmail="  Sam@DailyLaughs.com " />);
    await sendCode();
    expect(auth.send).toHaveBeenCalledWith({ email: SAM, type: "sign-in" });
    expect(
      screen.getByText(/Enter the 6-digit code we sent to/).textContent,
    ).toBe("Enter the 6-digit code we sent to s…@dailylaughs.com.");
    expect(live()).toBe("Code sent to s…@dailylaughs.com");
    const field = codeField() as HTMLInputElement;
    expect(field.inputMode).toBe("numeric");
    expect(field.autocomplete).toBe("one-time-code");
    expect(field.maxLength).toBe(6);
    expect(field.pattern).toBe("[0-9]*");
  });

  it("verifies on the 6th digit, then collapses to the Confirmed line with the focus", async () => {
    const onConfirmed = vi.fn();
    auth.signIn.mockResolvedValue(OK);
    render(<Harness onConfirmed={onConfirmed} />);
    await sendCode();
    await typeCode("48291");
    expect(auth.signIn).not.toHaveBeenCalled();
    await typeCode("482913");
    expect(auth.signIn).toHaveBeenCalledWith({ email: SAM, otp: "482913" });
    const line = await screen.findByText(`Email confirmed · ${SAM}`);
    await waitFor(() =>
      expect(document.activeElement).toBe(line.parentElement),
    );
    expect(onConfirmed).toHaveBeenCalledWith(SAM);
    expect(live()).toBe("Email confirmed");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("Enter and Confirm check the code too, and the same wrong code isn't sent twice by typing", async () => {
    auth.signIn.mockResolvedValue(failed(400, "INVALID_OTP"));
    render(<Harness />);
    await sendCode();
    await typeCode("111111");
    expect(auth.signIn).toHaveBeenCalledOnce();
    await typeCode("11111");
    await typeCode("111111");
    expect(auth.signIn).toHaveBeenCalledOnce();
    await act(async () => {
      fireEvent.keyDown(codeField(), { key: "Enter" });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    });
    expect(auth.signIn).toHaveBeenCalledTimes(3);
  });

  it.each([
    [
      failed(400, "INVALID_OTP"),
      "That code didn't work. Check it or send a new one.",
    ],
    [failed(400, "OTP_EXPIRED"), "That code expired. Send a new one."],
    [failed(403, "TOO_MANY_ATTEMPTS"), "Too many tries. Send a new code."],
    [failed(429), "Too many tries. Wait a minute and try again."],
  ])(
    "a failed check reads its error under the code field (%o)",
    async (answer, message) => {
      auth.signIn.mockResolvedValue(answer);
      render(<Harness />);
      await sendCode();
      await typeCode("482913");
      expect(await screen.findByText(message)).toBeTruthy();
      expect(codeField().getAttribute("aria-invalid")).toBe("true");
      expect(codeField().getAttribute("aria-describedby")).toBe(
        screen.getByText(message).parentElement?.id,
      );
    },
  );

  it.each([
    [
      () => Promise.resolve(failed(429)),
      "Too many tries. Wait a minute and try again.",
    ],
    [() => Promise.resolve(failed(500)), "Couldn't send the code. Try again."],
    [
      () => Promise.reject(new TypeError("fetch")),
      "Couldn't send the code. Try again.",
    ],
  ])(
    "a failed send reads its error under Send code (%#)",
    async (answer, message) => {
      auth.send.mockImplementationOnce(answer);
      render(<Harness />);
      await act(async () => {
        fireEvent.click(sendButton());
      });
      const error = await screen.findByText(message);
      expect(sendButton().getAttribute("aria-describedby")).toBe(
        error.parentElement?.id,
      );
      expect(document.activeElement).toBe(sendButton());
      expect(screen.queryByLabelText("6-digit code")).toBeNull();
    },
  );

  it("an empty or invalid Email shows its own error and takes the focus; nothing is sent", async () => {
    render(<Harness initialEmail="sam@" />);
    await act(async () => {
      fireEvent.click(sendButton());
    });
    const email = screen.getByLabelText("Email");
    expect(
      screen.getByText("Enter an email address like name@example.com."),
    ).toBeTruthy();
    expect(email.getAttribute("aria-invalid")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(email));
    expect(auth.send).not.toHaveBeenCalled();
  });

  it("shares the Email with Your details both ways; a new address in the Code step goes back to Send", async () => {
    render(<Harness />);
    const details = screen.getByLabelText("Details email") as HTMLInputElement;
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "ana@studio.com" },
    });
    expect(details.value).toBe("ana@studio.com");
    fireEvent.change(details, { target: { value: SAM } });
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe(
      SAM,
    );
    await sendCode();
    fireEvent.change(details, { target: { value: "ana@studio.com" } });
    expect(screen.queryByLabelText("6-digit code")).toBeNull();
    expect(sendButton()).toBeTruthy();
  });

  it("Use a different email: back to Send, the Email field focused", async () => {
    render(<Harness />);
    await sendCode();
    fireEvent.click(
      screen.getByRole("button", { name: "Use a different email" }),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Email")),
    );
  });

  it("offers another session's email: Use it fills the Email and confirms with no code", async () => {
    const onConfirmed = vi.fn();
    render(
      <Harness sessionEmail="maya@example.com" onConfirmed={onConfirmed} />,
    );
    expect(
      screen.getByText("You're signed in as maya@example.com."),
    ).toBeTruthy();
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Use maya@example.com" }),
      );
    });
    expect(onConfirmed).toHaveBeenCalledWith("maya@example.com");
    expect(
      (screen.getByLabelText("Details email") as HTMLInputElement).value,
    ).toBe("maya@example.com");
    expect(screen.getByText("Email confirmed · maya@example.com")).toBeTruthy();
    expect(auth.send).not.toHaveBeenCalled();
  });

  it("says nothing of a session with the same email (the page confirms that one)", () => {
    render(<Harness sessionEmail={SAM} />);
    expect(screen.queryByText(/You're signed in as/)).toBeNull();
  });

  it("asks to confirm under Send code, or under the code field, when the page requires it", async () => {
    render(<Harness required />);
    const ask = "Confirm your email to turn on auto-renewal.";
    expect(sendButton().getAttribute("aria-describedby")).toBe(
      screen.getByText(ask).parentElement?.id,
    );
    await sendCode();
    expect(codeField().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(ask)).toBeTruthy();
  });
});
