// Sign in, create account, password recovery and the redirect page
// (Showcase-2: "Authentication", "Create Account", "Password Recovery").
// Everything goes to Supabase Auth from the browser (src/lib/account.ts).
import { useEffect, useRef, useState, type SubmitEvent, type ReactNode } from "react";
import {
  finishRedirect,
  rememberSession,
  resendConfirmation,
  sendPasswordReset,
  signInWithPassword,
  signInWithProvider,
  signUp,
  updatePassword,
  verifyEmailCode,
} from "../lib/account.ts";
import { SITE_NAME } from "../lib/brand.ts";
import { useAccount } from "./hooks.ts";
import { Icon } from "./Icon.tsx";

const PROVIDERS = new Set(
  String(import.meta.env.PUBLIC_AUTH_PROVIDERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

function Github() {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" /></svg>
  );
}
function Google() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" /><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" /><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z" /><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" /></svg>
  );
}

// When accounts can't be used, every form says so once, at the top, and the
// learner is pointed back to the lessons.
function useBlocked(): ReactNode | undefined {
  const status = useAccount();
  if (status.kind === "unconfigured") {
    return (
      <div className="notice"><Icon name="info" /><p>Accounts aren't switched on for this copy of the site. Everything works without one: your progress is saved in this browser. <a href="/dashboard/">Go to your dashboard</a></p></div>
    );
  }
  if (status.kind === "unavailable") {
    return (
      <div className="notice warn"><Icon name="alert" /><p>Sign-in is temporarily unavailable: {status.reason}. Lessons still work, and your progress is saved in this browser. <a href="/dashboard/">Go to your dashboard</a></p></div>
    );
  }
  return undefined;
}

function Password({ id, value, onChange, autoComplete, invalid, minLength = 8 }: { id: string; value: string; onChange: (v: string) => void; autoComplete: string; invalid?: boolean; minLength?: number }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="input-wrap">
      <input id={id} className="input" type={shown ? "text" : "password"} value={value} onChange={(e) => onChange(e.target.value)} autoComplete={autoComplete} required minLength={minLength} aria-invalid={invalid || undefined} />
      <button type="button" onClick={() => setShown(!shown)} aria-label={shown ? "Hide password" : "Show password"} aria-pressed={shown}>
        <Icon name={shown ? "eye-off" : "eye"} size={18} />
      </button>
    </div>
  );
}

function Providers({ disabled }: { disabled: boolean }) {
  const [error, setError] = useState<string>();
  const any = PROVIDERS.size > 0;
  return (
    <>
      <div className="oauth">
        {(["github", "google"] as const).map((p) => (
          <button key={p} type="button" className="btn block" disabled={disabled || !PROVIDERS.has(p)}
            onClick={() => signInWithProvider(p).catch((e) => setError(e.message))}>
            {p === "github" ? <Github /> : <Google />}Continue with {p === "github" ? "GitHub" : "Google"}
          </button>
        ))}
        {!any && <p className="field-hint center">GitHub and Google sign-in are coming soon. Use email for now.</p>}
        {error && <p className="field-error" role="alert">{error}</p>}
      </div>
      <p className="or"><span>or</span></p>
    </>
  );
}

function Brand({ title, sub }: { title: string; sub?: string }) {
  return (
    <header className="auth-head">
      <a className="brand auth-brand" href="/">
        <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 3 7l9 5 9-5-9-5Z" /><path d="m3 12 9 5 9-5" /><path d="m3 17 9 5 9-5" /></svg>
        <span>{SITE_NAME}</span>
      </a>
      <h1>{title}</h1>
      {sub && <p>{sub}</p>}
    </header>
  );
}

function next(): string {
  const value = new URLSearchParams(location.search).get("next") ?? "/dashboard/";
  return value.startsWith("/") && !value.startsWith("//") ? value : "/dashboard/";
}

export function SignIn() {
  const blocked = useBlocked();
  const status = useAccount();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (status.kind === "signed-in" && !busy) location.replace(next());
  }, [status.kind]);

  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      rememberSession(remember);
      await signInWithPassword(email, password);
      location.href = next();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="auth-card">
      <Brand title="Welcome back" sub="Continue your learning journey" />
      {blocked}
      <Providers disabled={Boolean(blocked)} />
      <form onSubmit={submit} className="auth-form" noValidate={false}>
        <div className="field"><label htmlFor="email">Email</label><input id="email" className="input" type="email" autoComplete="email" placeholder="you@example.com" required value={email} onChange={(e) => setEmail(e.target.value)} disabled={Boolean(blocked)} /></div>
        <div className="field"><label htmlFor="password">Password</label><Password id="password" value={password} onChange={setPassword} autoComplete="current-password" invalid={Boolean(error)} /></div>
        <div className="auth-row">
          <label className="check-label"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />Remember me</label>
          <a href="/reset-password/">Forgot password?</a>
        </div>
        {error && <p className="field-error" role="alert">{error}</p>}
        <button className="btn primary block" type="submit" disabled={busy || Boolean(blocked)}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
      <p className="auth-foot">Don't have an account? <a href="/sign-up/">Create a free account</a></p>
    </div>
  );
}

export function SignUp() {
  const blocked = useBlocked();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!/[a-z]/i.test(password) || !/\d/.test(password) || password.length < 8) {
      setError("Use at least 8 characters, with letters and numbers.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const { needsConfirmation } = await signUp(name.trim(), email, password);
      setPassword("");
      if (needsConfirmation) setSent(true);
      else location.href = "/welcome/";
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (sent) return <CheckEmail email={email} kind="signup" />;

  return (
    <div className="auth-card">
      <Brand title="Create your free account" sub="It's free, always. No hidden fees." />
      {blocked}
      <Providers disabled={Boolean(blocked)} />
      <form onSubmit={submit} className="auth-form">
        <div className="field"><label htmlFor="name">Name</label><input id="name" className="input" autoComplete="name" maxLength={80} required value={name} onChange={(e) => setName(e.target.value)} disabled={Boolean(blocked)} /></div>
        <div className="field"><label htmlFor="email">Email</label><input id="email" className="input" type="email" autoComplete="email" placeholder="you@example.com" required value={email} onChange={(e) => setEmail(e.target.value)} disabled={Boolean(blocked)} /></div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <Password id="password" value={password} onChange={setPassword} autoComplete="new-password" invalid={Boolean(error)} />
          <span className="field-hint">At least 8 characters, with letters and numbers.</span>
        </div>
        <ul className="ticks small-ticks">
          <li><Icon name="circle-check" size={16} /><span>Completely free, forever</span></li>
          <li><Icon name="circle-check" size={16} /><span>Your progress on every device</span></li>
          <li><Icon name="circle-check" size={16} /><span>Save bookmarks, notes and gate results</span></li>
        </ul>
        {error && <p className="field-error" role="alert">{error}</p>}
        <button className="btn primary block" type="submit" disabled={busy || Boolean(blocked)}>{busy ? "Creating account…" : "Create account"}</button>
      </form>
      <p className="auth-foot">Already have an account? <a href="/sign-in/">Sign in</a></p>
    </div>
  );
}

type EmailCodeKind = "signup" | "reset";
const EMAIL_CODE_LENGTH = 6;

function EmailCodeForm({ email: knownEmail, kind }: { email?: string; kind: EmailCodeKind }) {
  const blocked = useBlocked();
  const emailInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const verifying = useRef(false);
  const [email, setEmail] = useState(knownEmail ?? "");
  const [code, setCode] = useState("");
  const [verification, setVerification] = useState<"idle" | "checking" | "accepted" | "rejected">("idle");
  const [resending, setResending] = useState(false);
  const [resendRequested, setResendRequested] = useState(false);
  const [error, setError] = useState<string>();
  const busy = verification === "checking" || verification === "accepted";

  const verify = async (value: string) => {
    if (value.length !== EMAIL_CODE_LENGTH || verifying.current || resending || blocked) return;
    if (emailInput.current && !emailInput.current.reportValidity()) return;
    verifying.current = true;
    setVerification("checking");
    setResendRequested(false);
    setError(undefined);
    try {
      const destination = await verifyEmailCode(email.trim(), value, kind);
      setVerification("accepted");
      window.setTimeout(() => location.replace(destination), 650);
    } catch (err) {
      verifying.current = false;
      setVerification("rejected");
      setError((err as Error).message);
      codeInput.current?.select();
    }
  };

  const resend = async () => {
    if (emailInput.current && !emailInput.current.reportValidity()) return;
    setResending(true);
    setVerification("idle");
    setResendRequested(false);
    setError(undefined);
    try {
      if (kind === "signup") await resendConfirmation(email.trim());
      else await sendPasswordReset(email.trim());
      setCode("");
      setResendRequested(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setResending(false);
    }
  };

  return (
    <form className="auth-form" onSubmit={(e) => {
      e.preventDefault();
      void verify(code);
    }}>
      {blocked}
      {knownEmail === undefined && (
        <div className="field"><label htmlFor="verify-email">Email</label><input ref={emailInput} id="verify-email" className="input" type="email" autoComplete="email" required value={email} disabled={busy || resending} onChange={(e) => {
          setEmail(e.target.value);
          setCode("");
          setVerification("idle");
          setError(undefined);
        }} /></div>
      )}
      <div className="field">
        <label htmlFor="email-code">6-digit verification code</label>
        <div className="email-code" data-verification={verification}>
          <input ref={codeInput} id="email-code" inputMode="numeric" autoComplete="one-time-code" value={code}
            disabled={Boolean(blocked) || !email.trim()} readOnly={busy || resending}
            aria-invalid={verification === "rejected"} aria-describedby={error ? "email-code-error" : undefined}
            onChange={(e) => {
              const value = e.target.value.replace(/\D/g, "").slice(0, EMAIL_CODE_LENGTH);
              setCode(value);
              setVerification("idle");
              setError(undefined);
              void verify(value);
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              void verify(code);
            }} />
          {Array.from({ length: EMAIL_CODE_LENGTH }, (_, i) => (
            <span aria-hidden="true" data-current={i === Math.min(code.length, EMAIL_CODE_LENGTH - 1)} key={i}>{code[i] ?? ""}</span>
          ))}
        </div>
      </div>
      {verification === "checking" && <p className="field-hint" role="status">Checking your code…</p>}
      {verification === "accepted" && <p className="email-code-success" role="status">Code verified. Continuing…</p>}
      {error && <p id="email-code-error" className="field-error" role="alert">{error}</p>}
      <button className="btn" type="button" disabled={busy || resending || Boolean(blocked) || !email.trim()} onClick={resend}>{resending ? "Requesting…" : "Resend email"}</button>
      {resendRequested && <p className="field-hint" role="status">Request received. Check your inbox and spam folder.</p>}
    </form>
  );
}

export function VerifyEmail() {
  const kind = new URLSearchParams(location.search).get("type") === "reset" ? "reset" : "signup";
  return (
    <div className="auth-card">
      <Brand title={kind === "reset" ? "Verify your password reset" : "Verify your email"} sub="Enter the email address and code from your message." />
      <EmailCodeForm kind={kind} />
      <p className="auth-foot"><a href="/sign-in/">Back to sign in</a></p>
    </div>
  );
}

function CheckEmail({ email, kind }: { email: string; kind: EmailCodeKind }) {
  return (
    <div className="auth-card">
      <Brand title="Check your email" />
      <p>Check <strong>{email}</strong> for the {kind === "signup" ? "signup confirmation" : "password reset"}. Enter the code below or follow the instructions in the email.</p>
      <EmailCodeForm email={email} kind={kind} />
      <p className="auth-foot"><a href="/sign-in/">Back to sign in</a></p>
    </div>
  );
}

export function ResetRequest() {
  const blocked = useBlocked();
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  if (sent) return <CheckEmail email={email} kind="reset" />;
  return (
    <div className="auth-card">
      <header className="auth-head">
        <span className="auth-icon"><Icon name="layers" size={34} /></span>
        <h1>Reset your password</h1>
        <p>Enter your email to request password reset instructions.</p>
      </header>
      {blocked}
      <form className="auth-form" onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(undefined);
        try { await sendPasswordReset(email); setSent(true); } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
      }}>
        <div className="field"><label htmlFor="email">Email</label><input id="email" className="input" type="email" autoComplete="email" placeholder="you@example.com" required value={email} onChange={(e) => setEmail(e.target.value)} disabled={Boolean(blocked)} /></div>
        {error && <p className="field-error" role="alert">{error}</p>}
        <button className="btn primary block" type="submit" disabled={busy || Boolean(blocked)}><Icon name="send" size={16} />{busy ? "Sending…" : "Send reset email"}</button>
      </form>
      <p className="auth-foot">Remembered your password? <a href="/sign-in/">Sign in</a></p>
    </div>
  );
}

export function NewPassword({ mode = "reset" }: { mode?: "reset" | "change" }) {
  const status = useAccount();
  const changing = mode === "change";
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  if (done) {
    return (
      <div className="auth-card center">
        <span className="auth-done"><Icon name="circle-check" size={40} /></span>
        <h1>Password changed</h1>
        <p>Use your new password next time you sign in.</p>
        {changing ? <a className="btn primary" href="/settings/">Back to settings</a> : <a className="btn primary" href="/dashboard/">Go to your dashboard</a>}
      </div>
    );
  }
  return (
    <div className="auth-card">
      <Brand title={changing ? "Change your password" : "Choose a new password"} />
      {status.kind === "signed-out" && (
        <div className="notice warn"><Icon name="alert" />{changing ? <p><a href="/sign-in/?next=/settings/password/">Sign in</a> to change your password.</p> : <p>Verify the code from your reset email first. <a href="/reset-password/">Request a new code</a></p>}</div>
      )}
      <form className="auth-form" onSubmit={async (e) => {
        e.preventDefault();
        if (!/[a-z]/i.test(password) || !/\d/.test(password) || password.length < 8) { setError("Use at least 8 characters, with letters and numbers."); return; }
        if (password !== confirmation) { setError("The new passwords don't match."); return; }
        setBusy(true);
        setError(undefined);
        try {
          await updatePassword(password, changing ? current : undefined);
          setCurrent("");
          setPassword("");
          setConfirmation("");
          setDone(true);
        } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
      }}>
        {changing && <div className="field"><label htmlFor="current-password">Current password</label><Password id="current-password" value={current} onChange={setCurrent} autoComplete="current-password" minLength={1} /></div>}
        <div className="field"><label htmlFor="password">New password</label><Password id="password" value={password} onChange={setPassword} autoComplete="new-password" invalid={Boolean(error)} /><span className="field-hint">At least 8 characters, with letters and numbers.</span></div>
        <div className="field"><label htmlFor="confirm-password">Confirm new password</label><Password id="confirm-password" value={confirmation} onChange={setConfirmation} autoComplete="new-password" invalid={Boolean(error) && password !== confirmation} /></div>
        {error && <p className="field-error" role="alert">{error}</p>}
        <button className="btn primary block" type="submit" disabled={busy || status.kind !== "signed-in"}>{busy ? "Saving…" : "Save password"}</button>
      </form>
      {changing && <p className="auth-foot"><a href="/reset-password/">Forgot your current password?</a></p>}
    </div>
  );
}

export function Callback() {
  const [error, setError] = useState<string>();
  useEffect(() => {
    finishRedirect()
      .then((to) => location.replace(to))
      .catch((err) => setError((err as Error).message));
  }, []);
  if (error) {
    return (
      <div className="auth-card center">
        <span className="auth-done bad"><Icon name="alert" size={40} /></span>
        <h1>That link didn't work</h1>
        <p>{error}</p>
        <a className="btn primary" href="/sign-in/">Sign in</a>
      </div>
    );
  }
  return (
    <div className="auth-card center" role="status">
      <span className="spinner" aria-hidden="true" />
      <h1>Signing you in…</h1>
      <p>This usually takes a second.</p>
    </div>
  );
}
