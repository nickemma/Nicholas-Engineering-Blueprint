// Runs on every page of the new layouts: connects the account if there is one,
// and shows a banner while the browser is offline. Lessons and progress keep
// working offline; only syncing waits.
import { startAccounts } from "../lib/account.ts";

// Appearance is applied by the inline script in src/components/Head.astro.
void startAccounts();

function offlineBanner() {
  let banner = document.getElementById("offline");
  if (navigator.onLine) {
    banner?.remove();
    return;
  }
  if (banner) return;
  banner = document.createElement("div");
  banner.id = "offline";
  banner.className = "offline";
  banner.setAttribute("role", "status");
  banner.textContent = "You're offline. Pages you've opened still work, and your progress is saved in this browser.";
  document.body.append(banner);
}
addEventListener("online", offlineBanner);
addEventListener("offline", offlineBanner);
offlineBanner();
