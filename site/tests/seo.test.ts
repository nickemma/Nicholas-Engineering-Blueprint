import assert from "node:assert/strict";
import { test } from "node:test";
import { isPrivate, shorten, summary } from "../src/lib/seo.ts";

test("a description is the page's own opening, without code or tags", () => {
  assert.equal(
    summary('<p>Needs Go</p><p>A server that <em>says</em> &quot;done&quot; before the disk has <code>a &lt; b</code> isn&#39;t safe. Next.</p>'),
    'A server that says "done" before the disk has a < b isn\'t safe. Next.',
  );
  assert.equal(summary("<p>Short.</p>"), undefined);
  assert.equal(summary("<h2>Nothing here</h2>"), undefined);
});

test("a long description ends with a sentence, or between two words", () => {
  const sentence = `${"word ".repeat(16)}end. `;
  assert.equal(shorten(sentence + "more ".repeat(40)), sentence.trim());
  const cut = shorten("word ".repeat(60));
  assert.ok(cut.length <= 160 && cut.endsWith("word…"), cut);
});

test("a learner's own pages stay out of the search, and lessons don't", () => {
  for (const path of ["/dashboard/", "/settings/password/", "/sign-in/", "/404.html", "/404/"]) assert.ok(isPrivate(path), path);
  for (const path of ["/", "/progress-notes/", "/library/", "/2-core/01-go-runtime-and-reliable-services/"]) assert.ok(!isPrivate(path), path);
});
