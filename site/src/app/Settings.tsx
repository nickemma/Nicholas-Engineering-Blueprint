// "Settings" (Progress & Settings Dashboard-6, right half): account,
// appearance, accessibility, and data & privacy with export and delete.
// Notifications are left out: the site sends no reminder emails.
import { useState } from "react";
import { deleteAccount, exportAccountData, signOut, updateDisplayName } from "../lib/account.ts";
import { clearLocal, getState, setPreferences, type Preferences, type TextSize, type Theme } from "../lib/learner.ts";
import { displayName, useAccount, useHydrated, useLearner } from "./hooks.ts";
import { Icon } from "./Icon.tsx";
import type { IconName } from "../lib/icons.ts";

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const today = () => new Date().toISOString().slice(0, 10);

export default function Settings() {
  const hydrated = useHydrated();
  const state = useLearner();
  const prefs = hydrated ? state.preferences : getState().preferences;
  return (
    <div className="settings">
      <nav className="settings-nav" aria-label="Settings sections">
        <a href="#account"><Icon name="user" size={18} />Account</a>
        <a href="#preferences"><Icon name="settings" size={18} />Preferences</a>
        <a href="#accessibility"><Icon name="accessibility" size={18} />Accessibility</a>
        <a href="#data"><Icon name="shield" size={18} />Data & privacy</a>
        <a href="#about"><Icon name="info" size={18} />About</a>
      </nav>
      <div className="stack">
        <Account />
        <PreferencesCard prefs={prefs} />
        <AccessibilityCard prefs={prefs} />
        <DataCard />
        <section className="card" id="about" aria-labelledby="about-h">
          <div className="card-head"><div><h2 id="about-h" className="with-icon"><Icon name="info" />About</h2><p>A free, open learning platform. The lessons live in a public repository.</p></div></div>
          <ul className="facts">
            <li><Icon name="external" size={18} /><a href="/help/">Help & support</a></li>
            <li><Icon name="heart" size={18} /><a href="/support/">Support the project</a></li>
          </ul>
        </section>
      </div>
    </div>
  );
}

function Account() {
  const status = useAccount();
  const [name, setName] = useState<string>();
  const [message, setMessage] = useState<string>();
  const hasPassword = status.kind === "signed-in" && status.user.identities?.some((identity) => identity.provider === "email");
  return (
    <section className="card" id="account" aria-labelledby="acc-h">
      <div className="card-head"><div><h2 id="acc-h" className="with-icon"><Icon name="user" />Account</h2><p>An account keeps your progress, bookmarks and notes on every device. Everything works without one.</p></div></div>
      {status.kind === "loading" && <p className="muted">Checking your account…</p>}
      {status.kind === "unconfigured" && (
        <div className="notice"><Icon name="info" /><p>Accounts aren't switched on for this copy of the site. Your progress is saved in this browser.</p></div>
      )}
      {status.kind === "unavailable" && (
        <div className="notice warn"><Icon name="alert" /><p>Sign-in is temporarily unavailable ({status.reason}). Lessons still work, and your progress is saved in this browser until it's back.</p></div>
      )}
      {status.kind === "signed-out" && (
        <div className="setting-actions">
          <p className="muted">You're not signed in. Progress is saved in this browser only.</p>
          <a className="btn primary" href="/sign-in/">Sign in</a>
          <a className="btn" href="/sign-up/">Create a free account</a>
        </div>
      )}
      {status.kind === "signed-in" && (
        <div className="setting-list">
          <div className="setting">
            <Icon name="mail" />
            <div><strong>Email</strong><span>{status.user.email}</span></div>
          </div>
          <div className="setting">
            <Icon name="key" />
            <div><strong>Sign-in methods</strong><span>{(status.user.identities ?? []).map((i) => (i.provider === "email" ? "Email and password" : i.provider === "github" ? "GitHub" : i.provider === "google" ? "Google" : i.provider)).join(", ") || "Email and password"}</span></div>
            {hasPassword ? <a className="btn small" href="/settings/password/">Change password</a> : <a className="btn small" href="/reset-password/">Set a password</a>}
          </div>
          <form className="setting" onSubmit={async (e) => {
            e.preventDefault();
            try { await updateDisplayName(name ?? ""); setMessage("Name saved."); } catch (err) { setMessage(String((err as Error).message)); }
          }}>
            <Icon name="circle-user" />
            <div className="field grow">
              <label htmlFor="display-name">Display name</label>
              <input id="display-name" className="input" maxLength={80} value={name ?? displayName(status) ?? ""} onChange={(e) => setName(e.target.value)} />
            </div>
            <button className="btn small" type="submit" disabled={name === undefined}>Save</button>
          </form>
          {message && <p className="muted small" role="status">{message}</p>}
          <div className="setting-actions"><button type="button" className="btn" onClick={() => signOut().then(() => (location.href = "/"))}><Icon name="logout" size={16} />Sign out</button></div>
        </div>
      )}
    </section>
  );
}

function PreferencesCard({ prefs }: { prefs: Preferences }) {
  const themes: { id: Theme; label: string; icon: IconName }[] = [
    { id: "light", label: "Light", icon: "sun" },
    { id: "dark", label: "Dark", icon: "moon" },
    { id: "system", label: "System", icon: "monitor" },
  ];
  return (
    <section className="card" id="preferences" aria-labelledby="pref-h">
      <div className="card-head"><div><h2 id="pref-h" className="with-icon"><Icon name="settings" />Preferences</h2><p>Personalise your learning experience.</p></div></div>
      <div className="setting-list">
        <div className="setting top">
          <Icon name="monitor" />
          <div><strong>Appearance</strong><span>Choose your theme.</span></div>
        </div>
        <div className="theme-cards" role="radiogroup" aria-label="Theme">
          {themes.map((t) => (
            <button key={t.id} type="button" role="radio" aria-checked={prefs.theme === t.id} className="theme-card" onClick={() => setPreferences({ theme: t.id })}>
              <Icon name={t.icon} size={22} />{t.label}
              {prefs.theme === t.id && <span className="theme-tick"><Icon name="check" size={12} /></span>}
            </button>
          ))}
        </div>
        <div className="setting">
          <Icon name="route" />
          <div><strong>Learning goals</strong><span>Your goal, experience and track decide your route and the dashboard's next step.</span></div>
          <a className="btn small" href="/welcome/">Change</a>
        </div>
        <Toggle icon="flame" label="Show a learning streak" hint="Off by default. Counts the days in a row you studied." checked={prefs.showStreak} onChange={(v) => setPreferences({ showStreak: v })} />
      </div>
    </section>
  );
}

function AccessibilityCard({ prefs }: { prefs: Preferences }) {
  const sizes: { id: TextSize; label: string }[] = [
    { id: "small", label: "Small" },
    { id: "medium", label: "Medium" },
    { id: "large", label: "Large" },
  ];
  return (
    <section className="card" id="accessibility" aria-labelledby="a11y-h">
      <div className="card-head"><div><h2 id="a11y-h" className="with-icon"><Icon name="accessibility" />Accessibility</h2><p>Make the platform work better for you.</p></div></div>
      <div className="setting-list">
        <div className="setting">
          <Icon name="type" />
          <div><strong>Text size</strong><span>Scales the whole page.</span></div>
          <div className="seg" role="group" aria-label="Text size">
            {sizes.map((s) => (
              <button key={s.id} type="button" aria-pressed={prefs.textSize === s.id} onClick={() => setPreferences({ textSize: s.id })}>{s.label}</button>
            ))}
          </div>
        </div>
        <Toggle icon="contrast" label="High contrast" hint="Stronger text and borders for readability." checked={prefs.highContrast} onChange={(v) => setPreferences({ highContrast: v })} />
        <Toggle icon="play" label="Reduced motion" hint="Minimise animations and transitions, including in simulations." checked={prefs.reducedMotion} onChange={(v) => setPreferences({ reducedMotion: v })} />
        <Toggle icon="type" label="Dyslexia-friendly font" hint="Use a more readable font (Atkinson Hyperlegible)." checked={prefs.dyslexiaFont} onChange={(v) => setPreferences({ dyslexiaFont: v })} />
      </div>
    </section>
  );
}

function Toggle({ icon, label, hint, checked, onChange }: { icon: IconName; label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }) {
  const id = `t-${label.replace(/\W+/g, "-").toLowerCase()}`;
  return (
    <div className="setting">
      <Icon name={icon} />
      <div><label htmlFor={id}><strong>{label}</strong></label><span>{hint}</span></div>
      <span className="switch"><input id={id} type="checkbox" role="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} /><span /></span>
    </div>
  );
}

function DataCard() {
  const status = useAccount();
  const [busy, setBusy] = useState<string>();
  const [message, setMessage] = useState<{ kind: "ok" | "bad"; text: string }>();
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState("");
  const [deleting, setDeleting] = useState(false);
  const signedIn = status.kind === "signed-in";

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setMessage(undefined);
    try {
      await fn();
    } catch (err) {
      setMessage({ kind: "bad", text: (err as Error).message });
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <section className="card" id="data" aria-labelledby="data-h">
      <div className="card-head"><div><h2 id="data-h" className="with-icon"><Icon name="shield" />Data & privacy</h2><p>Your notes are private. Only you can read your progress, bookmarks and notes.</p></div></div>
      <div className="setting-list">
        <div className="setting">
          <Icon name="download" />
          <div><strong>Export my data</strong><span>{signedIn ? "Everything stored in your account: progress, activity, bookmarks, notes and gate results." : "Everything this browser has saved for you, as a JSON file."}</span></div>
          <button type="button" className="btn small" disabled={Boolean(busy)} onClick={() => run("export", async () => {
            if (signedIn) download(await exportAccountData(), `blueprint-data-${today()}.json`);
            else download(new Blob([JSON.stringify({ exported_at: new Date().toISOString(), ...getState() }, null, 2)], { type: "application/json" }), `blueprint-data-${today()}.json`);
            setMessage({ kind: "ok", text: "Export downloaded." });
          })}>{busy === "export" ? "Exporting…" : "Export"}</button>
        </div>
        <div className="setting">
          <Icon name="trash" />
          <div><strong>Clear local data</strong><span>Remove progress and preferences stored in this browser.{signedIn ? " Your account keeps its copy." : ""}</span></div>
          {confirmClear ? (
            <span className="confirm">
              <button type="button" className="btn small danger" onClick={() => { clearLocal(); setConfirmClear(false); setMessage({ kind: "ok", text: "This browser's data was cleared." }); }}>Clear it</button>
              <button type="button" className="btn small" onClick={() => setConfirmClear(false)}>Cancel</button>
            </span>
          ) : (
            <button type="button" className="btn small" onClick={() => setConfirmClear(true)}>Clear</button>
          )}
        </div>
        {signedIn && (
          <div className="setting top">
            <Icon name="user" />
            <div className="grow">
              <strong>Delete account</strong>
              <span>Permanently delete your account and everything stored in it. This can't be undone. Export first if you want a copy.</span>
              {deleting && (
                <div className="delete-confirm">
                  <label htmlFor="confirm-delete">Type DELETE to confirm</label>
                  <input id="confirm-delete" className="input" value={confirmDelete} onChange={(e) => setConfirmDelete(e.target.value)} autoComplete="off" />
                  <div className="setting-actions">
                    <button type="button" className="btn danger" disabled={confirmDelete !== "DELETE" || Boolean(busy)} onClick={() => run("delete", async () => {
                      await deleteAccount();
                      location.href = "/?deleted=1";
                    })}>{busy === "delete" ? "Deleting…" : "Delete my account"}</button>
                    <button type="button" className="btn" onClick={() => { setDeleting(false); setConfirmDelete(""); }}>Cancel</button>
                  </div>
                </div>
              )}
            </div>
            {!deleting && <button type="button" className="btn small danger" onClick={() => setDeleting(true)}>Delete</button>}
          </div>
        )}
        {message && <div className={`notice ${message.kind === "bad" ? "bad" : ""}`} role="status"><Icon name={message.kind === "bad" ? "alert" : "circle-check"} /><p>{message.text}</p></div>}
      </div>
    </section>
  );
}
