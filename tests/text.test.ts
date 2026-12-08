import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTags } from "@aihot/backend/lib/text";

// Regression coverage for HTML attributes that contain `>` in real source pages.
test("stripTags ignores > inside quoted HTML attributes", () => {
  assert.equal(
    stripTags('<a title="Platforms > Xbox [11,780 articles]" href="/xbox">Xbox</a>'),
    "Xbox",
  );
  assert.equal(stripTags("<a title='Platforms > Xbox' href='/xbox'>A > B</a>"), "A > B");
  assert.equal(stripTags(`<a title = "don't > do" href = '/xbox'>Xbox</a>`), "Xbox");
  assert.equal(stripTags(`<a\ttitle\n=\f"Platforms > Xbox" href='/xbox'>Xbox</a>`), "Xbox");
});

test("stripTags does not pair quotes inside unquoted attribute values", () => {
  assert.equal(stripTags("<a title=don't>Xbox</a><p>next paragraph</p>"), "Xbox next paragraph");
  assert.equal(stripTags("<a title=don't>Xbox</a><p title=it's>next paragraph</p>"), "Xbox next paragraph");
  assert.equal(stripTags(`<a data-note=a='b title="Platforms > Xbox">Xbox</a>`), "Xbox");
});

test("stripTags keeps existing comment handling without swallowing following text", () => {
  for (const comment of ["<!-- note -->", "<!-->", "<!--->", "<!-- note --!>", "<!-- don't -->"]) {
    assert.equal(stripTags(`${comment}<p>visible article</p>`), "visible article");
  }
});

test("a comment that holds a tag ends at its own close, and its tail is not text", () => {
  // A feed escapes the markup it means to keep out of the page: the comment carries an image, so its body has a `>`.
  assert.equal(stripTags('<!-- <img src="a"> -->hello'), "hello");
  assert.equal(stripTags('<p>x</p><!-- <img src="a"> --><p>y</p>'), "x y");
  // A comment that never closes keeps the old first-`>` behavior, so its tail still shows.
  assert.equal(stripTags("a<!-- b > c"), "a c");
  // The other close a comment may carry: `--!>` ends it too, even with a tag before it.
  assert.equal(stripTags("<!-- a > b --!>tail"), "tail");
  // An empty comment closes at once, so a later comment's close does not take the text between them.
  assert.equal(stripTags("<!-->abc<!-- c -->d"), "abc d");
  assert.equal(stripTags("<!--->abc<!-- c -->d"), "abc d");
  // Each comment's close is found in one pass, so a long page of comments is not read again per comment.
  const page = Array.from({ length: 5000 }, (_, i) => `<!-- wp:paragraph --><p>Paragraph ${i}.</p><!-- /wp:paragraph -->`).join("");
  const begun = performance.now();
  assert.equal(stripTags(page).split(" ").length, 10000);
  assert.ok(performance.now() - begun < 500, "comments are stripped in one pass");
  // Comments that never close are not searched to the end again one by one either.
  const unclosed = Array.from({ length: 5000 }, (_, i) => `<!-- <img src="${i}.png"> caption ${i}`).join(" ");
  const started = performance.now();
  assert.equal(stripTags(unclosed).split(" ").length, 10000);
  assert.ok(performance.now() - started < 500, "unclosed comments are stripped in one pass");
});

test("stripTags preserves existing spacing, entities, and hidden-content handling", () => {
  assert.equal(stripTags("<p>one</p><p>two</p>"), "one two");
  assert.equal(stripTags("a<br>b"), "a b");
  assert.equal(stripTags("<script>hidden</script><style>hidden</style><noscript>hidden</noscript>visible"), "visible");
  assert.equal(stripTags("&nbsp;&amp; &lt;code&gt; &quot;text&quot; &#39;one&apos;"), '& <code> "text" \'one\'');
});

test("stripTags keeps existing handling of incomplete tags and unclosed attribute quotes", () => {
  assert.equal(stripTags('text <a title="unfinished'), 'text <a title="unfinished');
  assert.equal(stripTags('text <a title="unfinished>visible'), "text");
  assert.equal(stripTags('<a ="unfinished>y">tail'), 'y">tail');
});
