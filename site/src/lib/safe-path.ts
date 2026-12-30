// Where to go after signing in. The address comes from the link, so anybody can
// write it: only a page of this site is allowed. Browsers read "/\host" and
// "/<tab>/host" as another site, so ask the URL parser instead of looking at
// the first letters.
const HERE = "https://here.invalid";

export function safePath(value: string | null, fallback = "/dashboard/"): string {
  if (!value?.startsWith("/")) return fallback;
  let url: URL;
  try {
    url = new URL(value, HERE);
  } catch {
    return fallback;
  }
  const path = url.pathname + url.search + url.hash;
  return url.origin === HERE && !path.startsWith("//") ? path : fallback;
}
