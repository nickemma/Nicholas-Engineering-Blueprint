// Code blocks and diagrams in lesson and guide text, shared by every layout.

// Code blocks: a header with the label from the lesson's marker (or
// "Terminal" for shell commands), and a Copy button.
for (const pre of document.querySelectorAll<HTMLElement>(".prose pre")) {
  const code = pre.querySelector("code");
  if (!code || code.classList.contains("language-mermaid") || pre.querySelector(".code-bar")) continue;
  const bar = document.createElement("div");
  bar.className = "code-bar";
  const label = document.createElement("span");
  const language = [...code.classList].find((name) => name.startsWith("language-"))?.slice(9);
  const terminal = !pre.dataset.label && ["bash", "sh", "shell", "console"].includes(language ?? "");
  label.textContent = terminal ? "Terminal" : pre.dataset.label ?? (language && language !== "text" ? language : "");
  if (terminal) pre.classList.add("is-terminal");
  if (pre.dataset.label === "Expected output") pre.classList.add("is-output");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "copy";
  button.textContent = "Copy";
  button.setAttribute("aria-label", `Copy ${label.textContent || "code"}`);
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(code.textContent ?? "");
      button.textContent = "Copied";
    } catch {
      button.textContent = "Select and copy";
    }
    setTimeout(() => (button.textContent = "Copy"), 1500);
  });
  bar.append(label, button);
  pre.prepend(bar);
}

// Mermaid diagrams, drawn in the browser; the source stays if drawing fails.
const diagrams = document.querySelectorAll<HTMLElement>("code.language-mermaid");
if (diagrams.length > 0) {
  const { default: mermaid } = await import("mermaid");
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  mermaid.initialize({ startOnLoad: false, theme: dark ? "dark" : "neutral", securityLevel: "strict" });
  for (const [i, code] of diagrams.entries()) {
    const holder = document.createElement("div");
    holder.className = "diagram";
    try {
      const { svg } = await mermaid.render(`diagram-${i}`, code.textContent ?? "");
      holder.innerHTML = svg;
      code.parentElement?.replaceWith(holder);
    } catch {
      // The diagram's source stays on the page.
    }
  }
}

export {};
