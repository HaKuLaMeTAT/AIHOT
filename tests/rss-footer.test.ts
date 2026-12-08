import "./setup.ts";
import assert from "node:assert/strict";
import http from "node:http";
import { after, test } from "node:test";
import { config } from "@aihot/backend/config";
import { fetchRss } from "@aihot/backend/sources/rss";
const pages = {
  "/trailer.xml": () => {
    const notice = `<p>The post <a href="https://example.org/trailer/1">How a model reads a clock</a> appeared first on <a href="https://example.org/">Example Blog</a>.</p>`;
    return `<?xml version="1.0"?><rss version="2.0"><channel><title>Blog</title>` +
      `<item><title>How a model reads a clock</title><link>https://example.org/trailer/1</link><pubDate>Wed, 25 Nov 2026 09:00:00 GMT</pubDate>` +
      `<description><![CDATA[<p>${"The benchmark ran on eight cards. ".repeat(4)}</p>${notice}]]></description>` +
      `<content:encoded><![CDATA[<p>${"The benchmark ran on eight cards, and every run is repeatable. ".repeat(20)}</p>${notice}]]></content:encoded></item>` +
      `<item><title>A note on clocks</title><link>https://example.org/trailer/2</link><pubDate>Wed, 25 Nov 2026 08:00:00 GMT</pubDate>` +
      `<description><![CDATA[<p>A note on clocks, and nothing else.</p><p>The post <a href="https://example.org/trailer/2">A note on clocks</a> appeared first on <a href="https://example.org/">Example Blog</a>.</p>]]></description></item>` +
      `<item><title>A story that mentions the notice</title><link>https://example.org/trailer/3</link><pubDate>Wed, 25 Nov 2026 07:00:00 GMT</pubDate>` +
      `<content:encoded><![CDATA[<p>${"The relay reached the desk before the release did. ".repeat(30)}</p>` +
      `<p>Its author said the model appeared first on a competitor's blog, which the archive confirms.</p>` +
      `<p>It appeared first on a rival site, and the paper says so.</p>]]></content:encoded></item>` +
      // The notice alone in the body, with no summary beside it: nothing is left to excerpt.
      `<item><title>Only the notice</title><link>https://example.org/trailer/4</link><pubDate>Wed, 25 Nov 2026 06:00:00 GMT</pubDate>` +
      `<content:encoded><![CDATA[<p>The post <a href="https://example.org/trailer/4">Only the notice</a> appeared first on <a href="https://example.org/">Example Blog</a>.</p>]]></content:encoded></item>` +
      // The same sentence up front: only the closing one goes, the story keeps its words.
      `<item><title>The notice opens</title><link>https://example.org/trailer/5</link><pubDate>Wed, 25 Nov 2026 05:00:00 GMT</pubDate>` +
      `<content:encoded><![CDATA[<p>The post The notice opens appeared first on Example Blog.</p>` +
      `<p>${"The archive keeps every release, and the page explains how. ".repeat(30)}</p>]]></content:encoded></item>` +
      // The story's own "the post" ahead of the notice: only the notice goes.
      `<item><title>Numbers</title><link>https://example.org/trailer/6</link><pubDate>Wed, 25 Nov 2026 04:00:00 GMT</pubDate>` +
      `<description><![CDATA[<p>The team said so in the post, and the numbers back it.</p><p>The post <a href="https://example.org/trailer/6">Numbers</a> appeared first on <a href="https://example.org/">Example Blog</a>.</p>]]></description></item>` +
      // The story's last words share the notice's paragraph: they stay in the body and the html.
      `<item><title>Results</title><link>https://example.org/trailer/7</link><pubDate>Wed, 25 Nov 2026 03:00:00 GMT</pubDate>` +
      `<content:encoded><![CDATA[<p>${"The run repeated the setup on every card. ".repeat(40)}</p>` +
      `<p>Accuracy fell to 71%. The post <a href="https://example.org/trailer/7">Results</a> appeared first on <a href="https://example.org/">Example Blog</a>.</p>]]></content:encoded></item>` +
      // A sentence after the notice: the notice is not the end, so nothing goes.
      `<item><title>Verified</title><link>https://example.org/trailer/8</link><pubDate>Wed, 25 Nov 2026 02:00:00 GMT</pubDate>` +
      `<description>The post Verified appeared first on Example Blog. We independently verified the result.</description></item>` +
      // The author's own sentences that only look like a notice: another sentence ahead of "appeared first on", or
      // more words after the site name.
      `<item><title>A correction</title><link>https://example.org/trailer/9</link><pubDate>Wed, 25 Nov 2026 01:00:00 GMT</pubDate>` +
      `<description>The article explains the result. A correction appeared first on Friday.</description></item>` +
      `<item><title>Checked</title><link>https://example.org/trailer/10</link><pubDate>Wed, 25 Nov 2026 00:30:00 GMT</pubDate>` +
      `<description>The post Checked appeared first on Yahoo! We verified the numbers.</description></item>` +
      // The story ends on a sentence of the notice's shape, and the platform's notice follows: only the notice goes.
      `<item><title>Twice</title><link>https://example.org/trailer/11</link><pubDate>Wed, 25 Nov 2026 00:20:00 GMT</pubDate>` +
      `<content:encoded><![CDATA[<p>${"The archive lists every edition it keeps. ".repeat(40)}</p><p>The article Twice appeared first on our website.</p>` +
      `<p>The post <a href="https://example.org/trailer/11">Twice</a> appeared first on <a href="https://example.org/">Example Blog</a>.</p>]]></content:encoded></item>` +
      // A headline that itself opens with "The article": the whole notice goes, not half of it.
      `<item><title>The article that changed AI</title><link>https://example.org/trailer/12</link><pubDate>Wed, 25 Nov 2026 00:10:00 GMT</pubDate>` +
      `<description>A short look back. The post The article that changed AI appeared first on Example Blog.</description></item>` +
      // The notice quoted by the author, with more said after the quote: nothing goes.
      `<item><title>Quoted</title><link>https://example.org/trailer/13</link><pubDate>Wed, 25 Nov 2026 00:05:00 GMT</pubDate>` +
      `<description>“The post Quoted appeared first on Example Blog.” We verified the numbers.</description></item>` +
      `<item><title>Confirmed</title><link>https://example.org/trailer/15</link><pubDate>Wed, 25 Nov 2026 00:04:00 GMT</pubDate>` +
      `<description>“The post Confirmed appeared first on Example Blog,” the editor confirmed.</description></item>` +
      `<item><title>Single</title><link>https://example.org/trailer/17</link><pubDate>Wed, 25 Nov 2026 00:03:00 GMT</pubDate>` +
      `<description>‘The post Single appeared first on Example Blog,’ the editor confirmed.</description></item>` +
      `<item><title>Attributed</title><link>https://example.org/trailer/18</link><pubDate>Wed, 25 Nov 2026 00:02:00 GMT</pubDate>` +
      `<description>The post Attributed appeared first on Example Blog, according to the editor.</description></item>` +
      // The story's picture shares the notice's paragraph: the paragraph stays, the text drops the notice.
      `<item><title>Pictured</title><link>https://example.org/trailer/14</link><pubDate>Wed, 25 Nov 2026 00:01:00 GMT</pubDate>` +
      `<content:encoded><![CDATA[<p>${"The chart sums up every run of the week. ".repeat(40)}</p>` +
      `<p><img src="https://example.org/chart.png"> The post <a href="https://example.org/trailer/14">Pictured</a> appeared first on <a href="https://example.org/">Example Blog</a>.</p>]]></content:encoded></item>` +
      // The author's note after the notice's paragraph, outside any block (the body's sanitizer makes it a paragraph of
      // its own): the notice is not at the end, so it stays.
      `<item><title>Noted</title><link>https://example.org/trailer/16</link><pubDate>Wed, 25 Nov 2026 00:00:30 GMT</pubDate>` +
      `<content:encoded><![CDATA[<p>${"The note follows the last run of the week. ".repeat(40)}</p>` +
      `<p>The post <a href="https://example.org/trailer/16">Noted</a> appeared first on <a href="https://example.org/">Example Blog</a>.</p> Editor's note: figures updated Monday.]]></content:encoded></item></channel></rss>`;
  },
};
const server = http.createServer((_req, res) => { res.setHeader("content-type", "application/rss+xml"); res.end(pages["/trailer.xml"]()); });
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const site = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
config.allowPrivateNetworkFetch = true;
after(() => new Promise<void>(resolve => server.close(() => resolve())));

test("a feed's closing notice is not the article: the excerpt and the body end where the post does", async () => {
  const read = async (summaryIsBody?: boolean) =>
    (await fetchRss({ id: "test-feed", config: { feedUrl: `${site}/trailer.xml`, ...(summaryIsBody ? { summaryIsBody } : {}) }, participation_mode: "editorial", cursor: null } as never, { force: true })).candidates;
  const [whole, note, decoy, onlyNotice, noticeFirst, ownWords, sharedBlock, after, correction, checked, twice, ownLead, quoted, confirmed, single, attributed, pictured, noted] = await read();
  assert.ok(whole!.bodyText!.length > 1200, "the article itself is still the body");
  assert.ok(/repeatable/.test(whole!.bodyText!), whole!.bodyText!);
  assert.ok(!/appeared first on/.test(whole!.bodyText!), `the body ends with the article: ${whole!.bodyText!.slice(-120)}`);
  assert.equal(whole!.excerpt, "The benchmark ran on eight cards. ".repeat(4).trim(), "the excerpt is the summary, without the notice");
  assert.ok(/every run is repeatable/.test(whole!.bodyHtml!) && !/appeared first on/.test(whole!.bodyHtml!), "the html keeps the story, not the notice's paragraph");
  assert.equal(note!.excerpt, "A note on clocks, and nothing else.");
  // The notice is a teaser mark: stripping it must not turn a teaser into a body a site declared whole.
  const declared = (await read(true))[1]!;
  assert.equal(declared.bodyStatus, "pending", "the notice still marks a teaser, so the page is fetched");
  assert.equal(declared.bodyText, null);
  // A story that mentions the phrase in passing keeps its paragraphs.
  assert.ok(/competitor's blog/.test(decoy!.bodyText!), decoy!.bodyText!);
  assert.ok(/appeared first on a rival site/.test(decoy!.bodyText!), "only the closing notice, the one its own lead marks, goes");
  // Nothing but the notice is nothing to excerpt: the entry falls back to its page like any bare feed item.
  assert.deepEqual([onlyNotice!.bodyStatus, onlyNotice!.bodyText, onlyNotice!.excerpt], ["pending", null, null], "a feed of nothing but the notice leaves no excerpt");
  // The same sentence ahead of the story is the story's own words and stays.
  assert.ok(/^The post The notice opens appeared first on Example Blog\./.test(noticeFirst!.bodyText!), noticeFirst!.bodyText!.slice(0, 80));
  assert.ok(/The archive keeps every release/.test(noticeFirst!.bodyText!), noticeFirst!.bodyText!);
  // The story saying "the post" before the notice keeps that sentence.
  assert.equal(ownWords!.excerpt, "The team said so in the post, and the numbers back it.");
  // The notice sharing the story's last paragraph: the paragraph's own sentence stays.
  assert.ok(/Accuracy fell to 71%\.$/.test(sharedBlock!.bodyText!), sharedBlock!.bodyText!.slice(-80));
  assert.ok(/Accuracy fell to 71%/.test(sharedBlock!.bodyHtml!), "the shared paragraph is kept in the html");
  // A full stop that ends a sentence ends the site name: what follows is not the notice's.
  assert.equal(after!.excerpt, "The post Verified appeared first on Example Blog. We independently verified the result.");
  // Only the entry's own headline makes the notice, and the site name does not run into another sentence.
  assert.equal(correction!.excerpt, "The article explains the result. A correction appeared first on Friday.");
  assert.equal(checked!.excerpt, "The post Checked appeared first on Yahoo! We verified the numbers.");
  // The body is cleaned once: the story's last sentence stays in the text as in the html.
  assert.ok(/The article Twice appeared first on our website\.$/.test(twice!.bodyText!), twice!.bodyText!.slice(-80));
  assert.ok(/our website/.test(twice!.bodyHtml!) && !/Example Blog/.test(twice!.bodyHtml!), twice!.bodyHtml!.slice(-160));
  assert.equal(ownLead!.excerpt, "A short look back.");
  assert.equal(quoted!.excerpt, "“The post Quoted appeared first on Example Blog.” We verified the numbers.");
  assert.equal(confirmed!.excerpt, "“The post Confirmed appeared first on Example Blog,” the editor confirmed.");
  assert.equal(single!.excerpt, "‘The post Single appeared first on Example Blog,’ the editor confirmed.");
  assert.equal(attributed!.excerpt, "The post Attributed appeared first on Example Blog, according to the editor.");
  assert.ok(/chart\.png/.test(pictured!.bodyHtml!), "the picture beside the notice is kept");
  assert.ok(!/appeared first on/.test(pictured!.bodyText!), pictured!.bodyText!.slice(-80));
  assert.ok(/Noted appeared first on Example Blog ?\. Editor's note: figures updated Monday\.$/.test(noted!.bodyText!), noted!.bodyText!.slice(-120));
});
