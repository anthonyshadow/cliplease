import { useEffect, useState } from "react";
import { OTP_RESEND_DELAY_MS } from "@/lib/sign-in";

/**
 * "Send a new code" shows 30 s after the latest send (01 J1.1), on /sign-in and in InlineEmailCode: call `sent` after
 * each send; `canResend` turns true once that send's 30 s have passed.
 */
export function useResendTimer(): { canResend: boolean; sent: () => void } {
  // Codes sent so far, and the send whose 30 s have passed.
  const [sends, setSends] = useState(0);
  const [readyFor, setReadyFor] = useState(0);
  useEffect(() => {
    if (sends === 0) return;
    const timer = setTimeout(() => setReadyFor(sends), OTP_RESEND_DELAY_MS);
    return () => clearTimeout(timer);
  }, [sends]);
  return {
    canResend: sends > 0 && readyFor === sends,
    sent: () => setSends((count) => count + 1),
  };
}
