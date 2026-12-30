// "Your notes" under every lesson and guide page (notes are
// private). Saved in this browser as you type, and to the account when signed
// in; only the learner can read them (RLS on the notes table).
import { useEffect, useId, useRef, useState } from "react";
import { setNote } from "../lib/learner.ts";
import { relativeTime } from "../lib/progress.ts";
import { useAccount, useHydrated, useLearner } from "./hooks.ts";
import { Icon } from "./Icon.tsx";

export default function Notes({ url }: { url: string }) {
  const state = useLearner();
  const account = useAccount();
  const hydrated = useHydrated();
  const saved = state.notes[url];
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const editing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const id = useId();

  // Follow the stored note (another tab, or a sync) unless the learner is typing.
  useEffect(() => {
    if (!editing.current) setText(saved?.body ?? "");
  }, [saved?.body]);
  useEffect(() => {
    if (hydrated && saved) setOpen(true);
  }, [hydrated]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const save = (value: string) => {
    clearTimeout(timer.current);
    setNote(url, value, document.title.split(" · ")[0]);
    editing.current = false;
  };
  const change = (value: string) => {
    editing.current = true;
    setText(value);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => save(value), 700);
  };

  const where = account.kind === "signed-in" ? "Saved to your account. Only you can read it." : "Saved in this browser. Only you can read it.";
  return (
    <details className="card notes" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>
        <Icon name="file" size={18} />
        <span>Your notes</span>
        {hydrated && saved && <span className="muted small">Edited {relativeTime(saved.updatedAt)}</span>}
        <Icon name="chevron-down" size={16} />
      </summary>
      <label className="sr-only" htmlFor={id}>Your notes on this page</label>
      <textarea
        id={id}
        rows={6}
        maxLength={20000}
        placeholder="What did you learn? What broke, and why? Write it in your own words."
        value={text}
        onChange={(e) => change(e.target.value)}
        onBlur={() => editing.current && save(text)}
      />
      <p className="notes-foot"><Icon name="lock" size={14} />{where}</p>
    </details>
  );
}
