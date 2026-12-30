// Checks from the security review: the way back after signing in, the complete
// export, and the headers of the live site.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { safePath } from "../src/lib/safe-path.ts";
import { allRows } from "../supabase/functions/_shared/pages.ts";

const site = "https://www.systemsblueprint.tech";

test("after signing in, a page of this site is kept as it is", () => {
  for (const path of ["/dashboard/", "/reset-password/new/", "/library/?q=raft#results", "/"]) assert.equal(safePath(path), path);
});

test("after signing in, no link can lead to another site", () => {
  const hostile = [
    null, "", "evil.example", "https://evil.example/", "javascript:alert(1)", "//evil.example/", "/\\evil.example/", "\\\\evil.example/",
    "/\t/evil.example/", "/\n/evil.example/", "\t//evil.example/", "/.//evil.example/", "/x/..//evil.example/", "///evil.example/", "/\\/evil.example/",
  ];
  for (const value of hostile) {
    assert.equal(new URL(safePath(value), `${site}/sign-in/`).origin, site, JSON.stringify(value));
  }
});

test("every row is exported, also when there are more than one answer can hold", async () => {
  for (const total of [0, 1, 9, 10, 11, 25, 30]) {
    const table = Array.from({ length: total }, (_, id) => ({ id }));
    const rows = await allRows(async (from, to) => ({ data: table.slice(from, to + 1), error: null }), 10);
    assert.deepEqual(rows, table, `${total} rows`);
  }
});

test("an export that fails halfway is an error, not a shorter file", async () => {
  let asked = 0;
  const ask = async () => (++asked === 1 ? { data: Array(10).fill({}), error: null } : { data: null, error: { message: "gone" } });
  await assert.rejects(allRows(ask, 10), /gone/);
});

test("every page is sent with the safety headers", () => {
  const { headers } = JSON.parse(fs.readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  const all = headers.find((rule: { source: string }) => rule.source === "/(.*)").headers;
  const value = (key: string) => all.find((header: { key: string }) => header.key === key)?.value ?? "";
  assert.match(value("Content-Security-Policy"), /frame-ancestors 'none'/);
  assert.equal(value("X-Content-Type-Options"), "nosniff");
  assert.ok(value("Referrer-Policy"));
});
