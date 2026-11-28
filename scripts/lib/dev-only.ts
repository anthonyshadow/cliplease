// The dev scripts' safety gate (07 D51): why a script must not run with `appEnv` (anything but development or test),
// or null. Each script checks it before it touches the database, naming the decision that limits it.
export function devOnlyRefusal(
  appEnv: string | undefined,
  decision: string,
): string | null {
  return appEnv === "development" || appEnv === "test"
    ? null
    : `refusing to run with APP_ENV=${appEnv || "(unset)"}: development or test only (${decision}).`;
}
