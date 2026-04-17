import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChapterContentService } from "../src/content/ChapterContentService.js";

describe("ChapterContentService.renderChapterContentFromNextData", () => {
  it("does not execute remote code from pageProps.code", () => {
    const service = new ChapterContentService();
    const html = `
      <html>
        <body>
          <script id="__NEXT_DATA__" type="application/json">
            ${JSON.stringify({
              props: {
                pageProps: {
                  code: "globalThis.__rce_marker__ = 'executed'; return { default: () => null };",
                },
              },
            })}
          </script>
        </body>
      </html>
    `;

    const rendered = service.renderChapterContentFromNextData(html);
    assert.equal(rendered, null);
    assert.equal((globalThis as Record<string, unknown>).__rce_marker__, undefined);
  });

  it("returns null when __NEXT_DATA__ JSON is invalid", () => {
    const service = new ChapterContentService();
    const html = `
      <html>
        <body>
          <script id="__NEXT_DATA__" type="application/json">{invalid json}</script>
        </body>
      </html>
    `;

    const rendered = service.renderChapterContentFromNextData(html);
    assert.equal(rendered, null);
  });

  it("extracts structured HTML fields without evaluating code", () => {
    const service = new ChapterContentService();
    const htmlSnippet = "<article><h1>Safe Content</h1><p>Hello</p></article>";
    const html = `
      <html>
        <body>
          <script id="__NEXT_DATA__" type="application/json">
            ${JSON.stringify({
              props: {
                pageProps: {
                  contentHtml: htmlSnippet,
                  code: "throw new Error('must not run')",
                },
              },
            })}
          </script>
        </body>
      </html>
    `;

    const rendered = service.renderChapterContentFromNextData(html);
    assert.equal(rendered, htmlSnippet);
  });
});
