// The same rule as the accounts service: supabase/config.jsonc,
// "password_requirements". Change both together.
const SYMBOLS = "!@#$%^&*()_+-=[]{};'\\:\"|<>?,./`~";

export const PASSWORD_HINT = "At least 8 characters, with a small letter, a capital letter, a number and a symbol such as @ or !.";

// Says what's missing, or nothing when the password is fine.
export function passwordProblem(password: string): string | undefined {
  const missing: string[] = [];
  if (!/[a-z]/.test(password)) missing.push("a small letter");
  if (!/[A-Z]/.test(password)) missing.push("a capital letter");
  if (!/[0-9]/.test(password)) missing.push("a number");
  if (![...password].some((c) => SYMBOLS.includes(c))) missing.push("a symbol such as @ or !");
  if (missing.length) return `Your password still needs ${missing.join(", ").replace(/, ([^,]*)$/, " and $1")}.`;
  if (password.length < 8) return "Use at least 8 characters.";
}
