// Render Markdown (GFM, LaTeX math, mhchem chemistry, code highlighting) into PNG pages.
// Run from the directory that has node_modules (data/wechat-bridge/render):
//   node render_markdown.mjs --out-dir DIR [--header "OpenCode"] [--width 720] [--max-height 1800] < input.md
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
// rehype-katex bundles its own katex (0.16.x); register mhchem on that same instance.
import "./node_modules/rehype-katex/node_modules/katex/dist/contrib/mhchem.mjs";
import { chromium } from "playwright-core";

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf("--" + name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}
const outDir = arg("out-dir", ".");
const header = arg("header", "");
const width = Number(arg("width", "720"));
const maxHeight = Number(arg("max-height", "1800"));
mkdirSync(outDir, { recursive: true });

const katexCss = readFileSync(new URL("./node_modules/rehype-katex/node_modules/katex/dist/katex.min.css", import.meta.url), "utf8");
const hlCss = readFileSync(new URL("./node_modules/highlight.js/styles/github.css", import.meta.url), "utf8");
const customCss = `
html,body{margin:0;padding:0;background:#ffffff;}
#root{width:${width}px;box-sizing:border-box;padding:18px 20px;background:#ffffff;color:#1a1a1a;font-family:"Microsoft YaHei","Segoe UI",Arial,sans-serif;font-size:15px;line-height:1.65;word-break:break-word;overflow-wrap:anywhere;}
.hdr{font-weight:700;color:#0b63c6;font-size:14px;margin-bottom:10px;padding-bottom:6px;border-bottom:1px solid #e5e7eb;}
#root h1{font-size:1.45em;margin:0.5em 0 0.35em;} #root h2{font-size:1.28em;margin:0.5em 0 0.35em;} #root h3{font-size:1.12em;margin:0.5em 0 0.3em;}
#root p{margin:0.45em 0;} #root ul,#root ol{margin:0.4em 0;padding-left:1.4em;}
#root pre{background:#f6f8fa;border:1px solid #e5e7eb;border-radius:8px;padding:10px;overflow-x:auto;font-size:13px;line-height:1.45;}
#root code{font-family:Consolas,"Courier New",monospace;font-size:0.92em;}
#root :not(pre) > code{background:#f3f4f6;padding:1px 5px;border-radius:4px;}
#root table{border-collapse:collapse;margin:0.5em 0;} #root th,#root td{border:1px solid #d1d5db;padding:4px 8px;}
#root th{background:#f3f4f6;}
#root blockquote{border-left:3px solid #d1d5db;margin:0.5em 0;padding:2px 10px;color:#4b5563;}
#root img{max-width:100%;} #root a{color:#0b63c6;}
.katex-display{overflow-x:auto;overflow-y:hidden;padding:4px 0;margin:0.5em 0;}
`;

const mdInput = readFileSync(0, "utf8").replace(/\r\n?/g, "\n").trim();
if (!mdInput) {
  console.log(JSON.stringify({ ok: false, error: "empty markdown" }));
  process.exit(0);
}

function buildHtml(md) {
  const body = renderToStaticMarkup(
    React.createElement(ReactMarkdown, {
      remarkPlugins: [remarkGfm, remarkMath],
      rehypePlugins: [rehypeKatex, [rehypeHighlight, { ignoreMissing: true }]],
    }, md),
  );
  const headerHtml = header ? `<div class="hdr">[${header.replace(/[<>&]/g, "")}]</div>` : "";
  return `<!doctype html><html><head><meta charset="utf-8"><style>${katexCss}\n${hlCss}\n${customCss}</style></head><body><div id="root">${headerHtml}${body}</div></body></html>`;
}

async function main() {
  const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--disable-gpu"] });
  const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
  const files = [];
  async function renderBlocks(blocks) {
    if (!blocks.length) return;
    const html = buildHtml(blocks.join("\n\n"));
    await page.setContent(html, { waitUntil: "load" });
    await page.evaluate(() => (document.fonts ? document.fonts.ready : Promise.resolve()));
    const h = await page.evaluate(() => Math.ceil(document.getElementById("root").getBoundingClientRect().height));
    if (h <= maxHeight || blocks.length === 1) {
      // A single oversized block (e.g. a huge code block): split it by lines if possible.
      if (blocks.length === 1 && h > maxHeight) {
        const lines = blocks[0].split("\n");
        if (lines.length > 4) {
          const mid = Math.ceil(lines.length / 2);
          await renderBlocks([lines.slice(0, mid).join("\n")]);
          await renderBlocks([lines.slice(mid).join("\n")]);
          return;
        }
      }
      const file = join(outDir, `page-${files.length + 1}.png`);
      await page.locator("#root").screenshot({ path: file });
      files.push(file);
      return;
    }
    const mid = Math.ceil(blocks.length / 2);
    await renderBlocks(blocks.slice(0, mid));
    await renderBlocks(blocks.slice(mid));
  }
  const blocks = mdInput.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  await renderBlocks(blocks);
  await browser.close();
  console.log(JSON.stringify({ ok: files.length > 0, files }));
}
main().catch((e) => {
  console.log(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
});
