export { SITE_NAME, SITE_TAGLINE } from "./brand.ts";

// Community: GitHub Discussions at launch, Discord later.
export { REPO } from "./links.ts";
import { REPO } from "./links.ts";
export const DISCUSSIONS_URL = `${REPO}/discussions`;
export const ISSUES_URL = `${REPO}/issues/new/choose`;
export const FIRST_ISSUES_URL = `${REPO}/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22`;
export const CONTRIBUTING_URL = `${REPO}/blob/main/CONTRIBUTING.md`;
export const BENCHMARKS_URL = `${REPO}/blob/main/BENCHMARKS.md`;

// Voluntary support (no pricing). Empty until a support page such
// as GitHub Sponsors exists; the support page then shows its button.
export const SUPPORT_URL = "";
