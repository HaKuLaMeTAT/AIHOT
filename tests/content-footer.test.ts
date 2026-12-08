import assert from "node:assert/strict";
import { test } from "node:test";
import { trimTrailingChrome } from "@aihot/backend/content/sanitize";

test("a Chinese page's credit line and share headings go, its last sentence stays", () => {
  const article = "<p>合资品牌已经不再只是慢了一步的旁观者。</p><p>竞争格局都将是另一番景象。</p>";
  // A credit line is a whole block of its own, and it ends with a full stop like any other sentence.
  assert.equal(trimTrailingChrome(`${article}<p>某某网原创文章，未经授权禁止转载。详情见转载须知。</p>`), article);
  // Some pages put the share block after the credit line, others before it, and the headings come bare.
  assert.equal(trimTrailingChrome(`${article}<p>某某网原创文章，未经授权禁止转载。详情见转载须知。</p><p>分享：</p><p>相关文章</p>`), article);
  assert.equal(trimTrailingChrome(`${article}<p>分享：</p><p>相关文章</p><p>某某网原创文章，未经授权禁止转载。详情见转载须知。</p>`), article);
  // A bare image or video closing the body is the article's own, not an empty block.
  for (const media of ['<img src="https://example.org/a.png">', '<video src="https://example.org/a.mp4" controls></video>']) {
    assert.equal(trimTrailingChrome(`${article}${media}`), `${article}${media}`);
  }
  // An empty block between the article and its footer does not stop the trim.
  assert.equal(trimTrailingChrome(`${article}<p>某某网原创文章，未经授权禁止转载。详情见转载须知。</p><p></p><p>分享：</p><p>相关文章</p>`), article);
  // An article that simply ends on a rule or a blank paragraph keeps it.
  assert.equal(trimTrailingChrome(`${article}<hr>`), `${article}<hr>`);
  assert.equal(trimTrailingChrome(`${article}<p></p>`), `${article}<p></p>`);
  // The credit line can be split by links, and still goes with the body's last full stop.
  assert.equal(
    trimTrailingChrome(`${article}<p>某某网原创文章，<a href="https://example.org/terms">未经授权禁止转载</a>。详情见<a href="https://example.org/reprint">转载须知</a>。</p>`),
    article,
  );
  assert.equal(
    trimTrailingChrome("<p>循环还在加速，而我们到底何时踩刹车。（本文首发于某某App，作者｜某某）</p>"),
    "<p>循环还在加速，而我们到底何时踩刹车。</p>",
  );
  // A sentence that merely mentions a credit line is the article's own text.
  assert.equal(trimTrailingChrome("<p>该站声明未经授权禁止转载，但这篇报道仍然可以引用。</p>"), "<p>该站声明未经授权禁止转载，但这篇报道仍然可以引用。</p>");
  // And a page that ends with an ordinary sentence keeps it.
  assert.equal(trimTrailingChrome("<p>这句话就是文章的结尾。</p>"), "<p>这句话就是文章的结尾。</p>");
  // A long body costs one pass over its tail, so thousands of its own full stops change nothing.
  const long = "<p>这一句是正文。</p>".repeat(3000);
  assert.equal(trimTrailingChrome(`${long}<p>某某网原创文章，未经授权禁止转载。详情见转载须知。</p>`), long);
  // And so does a long last block that carries the credit itself.
  const sentences = "这一句是正文。".repeat(3000);
  assert.equal(trimTrailingChrome(`<p>前文。</p><p>${sentences}某某网原创文章，未经授权禁止转载。</p>`), `<p>前文。</p><p>${sentences}</p>`);
  assert.equal(trimTrailingChrome(`<p>前文。</p><p>${sentences}（本文首发于某某App）</p>`), `<p>前文。</p><p>${sentences}</p>`);
});

test("a Chinese closing sentence about a reprint or a copyright is the article's own", () => {
  const before = "<p>前文。</p>";
  for (const end of [
    "<p>法院认定该公司未经授权转载了大量文章。</p>",
    "<p>法院认定，AI 生成图片的版权归使用者所有。</p>",
    // The same sentence as a block of its own after another block, not only as the whole body.
    "<p>该站声明未经授权禁止转载，但这篇报道仍然可以引用。</p>",
    "<p>前文很长。法院最终认定，该公司未经授权转载了大量文章。</p>",
    // A conclusion that reads exactly like a credit after its own opening words.
    "<p>法院认定，版权归创作者所有。</p>",
    "<p>法院裁定，未经许可不得转载。</p>",
    "<p>结论如此。（论文的实验细节见本文首发时附带的数据）</p>",
    "<p>法院认定涉案作品为原创，版权归创作者所有。</p>",
    "<p>前文很长。法院认定涉案作品为原创，版权归创作者所有。</p>",
    "<p>平台上的原创内容，版权归创作者所有。</p>",
    "<p>结论如此。（本文首发时附带的数据集现已开放下载）</p>",
    "<p>详见项目主页的版权声明。</p>",
    // A rule about someone else's work, in the same words a credit uses.
    "<p>新规很明确。未经作者授权，平台不得转载。</p>",
    "<p>未经作者授权，平台不得转载。</p>",
    "<p>结论很简单。图片版权归摄影师所有。</p>",
    "<p>运行即可看到结果。（编译：make all）</p>",
    "<p>结论如此。（本文首发于 2023 年，数据已更新）</p>",
  ]) assert.equal(trimTrailingChrome(before + end), before + end);
  // The site's own label in front of the notice, and a copyright line that names what it covers, are still credits.
  for (const credit of ["某某网原创稿件，未经许可，不得转载。", "本文版权归某某网所有。", "版权归原作者所有。详见《版权声明》。", "责任编辑：某某"]) {
    assert.equal(trimTrailingChrome(`${before}<p>${credit}</p>`), before);
  }
  // A credit after the last sentence of the same block goes, and that sentence stays, however short.
  assert.equal(trimTrailingChrome(`${before}<p>正文最后一句。某某网原创文章，未经授权禁止转载。</p>`), `${before}<p>正文最后一句。</p>`);
  // A link that held only the credit goes with it.
  assert.equal(
    trimTrailingChrome(`${before}<p>正文最后一句。某某网原创文章，<a href="https://example.org/terms">未经授权禁止转载</a>。</p>`),
    `${before}<p>正文最后一句。</p>`,
  );
  // Only the last block is read and tidied: a credit before a closing image, and the blank spans of other blocks, stay.
  const pictured = `${before}<p>图前一句。（本文首发于某某App）</p><img src="https://example.org/a.png">`;
  assert.equal(trimTrailingChrome(pictured), pictured);
  assert.equal(
    trimTrailingChrome(`<p>OpenAI<span> </span>API。</p><p>正文最后一句。某某网原创文章，未经授权禁止转载。</p>`),
    `<p>OpenAI<span> </span>API。</p><p>正文最后一句。</p>`,
  );
  // Only what the cut emptied is tidied: a blank span between the last block's own words stays.
  assert.equal(
    trimTrailingChrome(`${before}<p>OpenAI<span> </span>API。某某网原创文章，未经授权禁止转载。</p>`),
    `${before}<p>OpenAI<span> </span>API。</p>`,
  );
  // Cutting the credit keeps the escaped text in front of it escaped.
  assert.equal(
    trimTrailingChrome(`${before}<p>&lt;img src=x onerror=alert(1)&gt;正文。（本文首发于某某App，作者｜某某）</p>`),
    `${before}<p>&lt;img src=x onerror=alert(1)&gt;正文。</p>`,
  );
});
