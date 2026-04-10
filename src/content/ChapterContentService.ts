import * as cheerio from "cheerio";
import type { AnyNode, Element, Text as DomText } from "domhandler";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import type { Chapter, InternalBlock, NotionRichText } from "../types.js";

type InlineTextSegment = {
  kind: "text";
  content: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  code: boolean;
};

type InlineEquationSegment = {
  kind: "equation";
  expression: string;
};

type InlineSegment = InlineTextSegment | InlineEquationSegment;

type InlineStyleState = {
  kind: "text";
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  code: boolean;
};

type RichTextFromHtmlOptions = {
  preserveWhitespace?: boolean;
  maxTotalChars?: number;
};

const INITIAL_INLINE_STYLE: InlineStyleState = {
  kind: "text",
  bold: false,
  italic: false,
  underline: false,
  strikethrough: false,
  code: false,
};

export class ChapterContentService {
  public getCoursePrefix(ebookUrl: string): string {
    const url = new URL(ebookUrl);
    return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
  }

  public isLoginFallbackPage(html: string): boolean {
    const $ = cheerio.load(html);
    const nextDataRaw = $("script#__NEXT_DATA__").html();
    if (!nextDataRaw) {
      return false;
    }
    try {
      const nextData = JSON.parse(nextDataRaw) as { page?: string };
      return nextData.page === "/login";
    } catch {
      return false;
    }
  }

  public parseChaptersFromHtml(html: string, coursePrefix: string): Chapter[] {
    const $ = cheerio.load(html);
    const nextDataRaw = $("script#__NEXT_DATA__").html();
    if (nextDataRaw) {
      try {
        const nextData = JSON.parse(nextDataRaw) as {
          props?: {
            pageProps?: {
              toc?: Array<{
                chapter?: number;
                title?: string;
                id?: string;
                free?: boolean;
                chapterGroup?: string;
                chapter_group?: string;
                group?: string;
                section?: string;
                sectionTitle?: string;
              }>;
            };
          };
        };
        const toc = nextData.props?.pageProps?.toc ?? [];
        if (toc.length > 0) {
          return toc
            .filter((item) => typeof item.id === "string" && item.id.length > 0)
            .map((item, index) => ({
              chapter: typeof item.chapter === "number" ? item.chapter : index,
              title: item.title?.trim() || item.id || `Chapter ${index}`,
              url: `${coursePrefix}/${item.id}`,
              isFree: typeof item.free === "boolean" ? item.free : null,
              chapterGroup:
                item.chapterGroup?.trim() ||
                item.chapter_group?.trim() ||
                item.group?.trim() ||
                item.section?.trim() ||
                item.sectionTitle?.trim() ||
                this.inferChapterGroupFromTocId(item.id),
            }));
        }
      } catch {
        // Fallback to regex-based extraction below.
      }
    }

    const normalizedHtml = html.replace(/\\\//g, "/");
    const escapedPrefix = coursePrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const reg = new RegExp(`${escapedPrefix}/[a-z0-9-]+`, "gi");
    const firstPos = new Map<string, number>();
    let matched = reg.exec(normalizedHtml);
    while (matched) {
      const value = matched[0].replace(/\/+$/, "");
      if (!firstPos.has(value)) {
        firstPos.set(value, matched.index);
      }
      matched = reg.exec(normalizedHtml);
    }

    return [...firstPos.entries()]
      .sort((a, b) => a[1] - b[1])
      .map(([url]) => url)
      .filter((url) => !url.endsWith("/system-design-interview"))
      .map((url, index) => {
        const slug = url.split("/").pop() ?? `chapter-${index}`;
        return {
          chapter: index,
          title: slug
            .split("-")
            .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
            .join(" "),
          url,
          isFree: null,
          chapterGroup: this.inferChapterGroupFromUrl(url, coursePrefix),
        };
      });
  }

  public parseChapterMeta(html: string, fallback: Chapter): Chapter {
    const $ = cheerio.load(html);
    const h1 = $("main h1").first().text().trim() || $("h1").first().text().trim();
    let chapter = fallback.chapter;
    const title = h1 || fallback.title;

    const menuCandidates: string[] = [];
    $("a, button, [role='menuitem']").each((_, el) => {
      const text = $(el).text().trim().replace(/\s+/g, " ");
      if (text) {
        menuCandidates.push(text);
      }
    });

    for (const text of menuCandidates) {
      const m = text.match(/^(\d{2})\s+(.+)$/);
      if (m && m[2].toLowerCase() === title.toLowerCase()) {
        chapter = Number.parseInt(m[1], 10);
        break;
      }
    }

    return { ...fallback, title, chapter };
  }

  private inferChapterGroupFromTocId(id: string | undefined): string | null {
    if (!id) {
      return null;
    }
    const normalized = id.replace(/^\/+|\/+$/g, "");
    if (!normalized.includes("/")) {
      return null;
    }
    const groupSlug = normalized.split("/")[0]?.trim();
    if (!groupSlug) {
      return null;
    }
    return groupSlug
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  }

  private inferChapterGroupFromUrl(url: string, coursePrefix: string): string | null {
    const normalizedPrefix = coursePrefix.replace(/\/+$/, "");
    if (!url.startsWith(`${normalizedPrefix}/`)) {
      return null;
    }
    const suffix = url.slice(normalizedPrefix.length + 1).replace(/^\/+|\/+$/g, "");
    if (!suffix.includes("/")) {
      return null;
    }
    const groupSlug = suffix.split("/")[0]?.trim();
    if (!groupSlug) {
      return null;
    }
    return groupSlug
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  }

  public renderChapterContentFromNextData(html: string): string | null {
    const $ = cheerio.load(html);
    const nextDataRaw = $("script#__NEXT_DATA__").html();
    if (!nextDataRaw) {
      return null;
    }

    let code = "";
    try {
      const nextData = JSON.parse(nextDataRaw) as { props?: { pageProps?: { code?: string } } };
      code = nextData.props?.pageProps?.code ?? "";
    } catch {
      return null;
    }
    if (!code) {
      return null;
    }

    try {
      const factory = new Function("_jsx_runtime", "React", `${code}`);
      const moduleObj = factory(jsxRuntime, React) as {
        default?: (props?: Record<string, unknown>) => unknown;
      };
      const renderable = moduleObj?.default as ((props?: Record<string, unknown>) => unknown) | undefined;
      if (typeof renderable !== "function") {
        return null;
      }

      const dynamicComponents: Record<string, unknown> = {};
      const defaultComponentNames = [
        "Figure",
        "Image",
        "Code",
        "Table",
        "Callout",
        "Quiz",
        "Youtube",
        "Video",
        "Tweet",
        "Mermaid",
      ];
      for (const name of defaultComponentNames) {
        dynamicComponents[name] = this.makeDynamicComponent(name);
      }

      const requiredReg = /[A-Za-z_$][A-Za-z0-9_$]*\("([A-Z][A-Za-z0-9_]*)",!0\)/g;
      let matched = requiredReg.exec(code);
      while (matched) {
        const name = matched[1];
        if (!dynamicComponents[name]) {
          dynamicComponents[name] = this.makeDynamicComponent(name);
        }
        matched = requiredReg.exec(code);
      }

      return renderToStaticMarkup(
        React.createElement(renderable as any, { components: dynamicComponents } as any),
      );
    } catch {
      return null;
    }
  }

  public htmlToBlocks(html: string, baseUrl: string): InternalBlock[] {
    const $ = cheerio.load(html);
    const main =
      $("main article").first() || $("article").first() || $("main").first() || $("body").first();
    const root = main.length ? main : $("body").first();
    const blocks: InternalBlock[] = [];

    const pushParagraph = (value: string): void => {
      const block = this.paragraph(value);
      if (block) {
        blocks.push(block);
      }
    };

    const pushParagraphFromElement = (el: cheerio.Cheerio<Element>): void => {
      const block = this.paragraphFromRichText(this.cheerioElementToRichText(el));
      if (block) {
        blocks.push(block);
      }
    };

    root.find("script, style, nav, footer, aside").remove();
    root.find("h1, h2, h3, pre, img, table, blockquote, hr, p, ul, ol").each((_, el) => {
      const node = $(el);
      const tag = (el.tagName || "").toLowerCase();
      if (this.isNestedBlockAlreadyCoveredByParent(node, tag)) {
        return;
      }

      if (tag === "h1" || tag === "h2" || tag === "h3") {
        const level = tag === "h1" ? 1 : tag === "h2" ? 2 : 3;
        const rich = this.cheerioElementToRichText(node);
        if (this.notionRichTextPlainText(rich).trim()) {
          blocks.push(this.headingFromRichText(level, rich));
        }
        return;
      }
      if (tag === "p") {
        pushParagraphFromElement(node);
        return;
      }
      if (tag === "blockquote") {
        const rich = this.cheerioElementToRichText(node, { maxTotalChars: 2000 });
        if (this.notionRichTextPlainText(rich).trim()) {
          blocks.push({ kind: "notion", block: { type: "quote", quote: { rich_text: rich } } });
        }
        return;
      }
      if (tag === "hr") {
        blocks.push({ kind: "notion", block: { type: "divider", divider: {} } });
        return;
      }
      if (tag === "pre") {
        const codeNode = node.find("code").first();
        const text = (codeNode.length ? codeNode.text() : node.text()).trim();
        if (!text) {
          return;
        }
        const language = this.parseLanguage(codeNode.attr("class") ?? node.attr("class") ?? "");
        blocks.push(this.codeBlock(text, language));
        return;
      }
      if (tag === "img") {
        const src = node.attr("src");
        if (!src) {
          return;
        }
        const block = this.imageBlock(new URL(src, baseUrl).toString());
        if (block) {
          blocks.push(block);
        }
        return;
      }
      if (tag === "ul" || tag === "ol") {
        node.children("li").each((__, li) => {
          const rich = this.cheerioElementToRichText($(li), { maxTotalChars: 2000 });
          if (!this.notionRichTextPlainText(rich).trim()) {
            return;
          }
          blocks.push({
            kind: "notion",
            block:
              tag === "ul"
                ? { type: "bulleted_list_item", bulleted_list_item: { rich_text: rich } }
                : { type: "numbered_list_item", numbered_list_item: { rich_text: rich } },
          });
        });
        return;
      }
      if (tag === "table") {
        const rows: NotionRichText[][] = [];
        node.find("tr").each((__, tr) => {
          const row: NotionRichText[] = [];
          $(tr)
            .find("th, td")
            .each((___, cell) => {
              const cellRich = this.cheerioElementToRichText($(cell), { maxTotalChars: 2000 });
              row.push(this.notionRichTextPlainText(cellRich).trim() ? cellRich : this.textToRichText(" "));
            });
          if (row.length) {
            rows.push(row);
          }
        });
        if (rows.length > 0) {
          const width = Math.max(...rows.map((r) => r.length));
          blocks.push({
            kind: "table",
            width,
            hasColumnHeader: node.find("thead tr").length > 0 || node.find("th").length > 0,
            rows: rows.map((row) => {
              const padded = [...row];
              while (padded.length < width) {
                padded.push(this.textToRichText(" "));
              }
              return padded;
            }),
          });
        }
      }
    });

    if (blocks.length === 0) {
      pushParagraph(root.text());
    }
    return blocks;
  }

  public hasMeaningfulBlocks(blocks: InternalBlock[]): boolean {
    for (const block of blocks) {
      if (block.kind === "table") {
        if (block.rows.length > 0) {
          return true;
        }
        continue;
      }
      const type = String(block.block.type ?? "");
      if (type !== "paragraph") {
        return true;
      }
      const paragraph = block.block.paragraph as
        | { rich_text?: Array<{ text?: { content?: string } }> }
        | undefined;
      const merged = (paragraph?.rich_text ?? []).map((item) => item?.text?.content ?? "").join("").trim();
      if (merged.length > 0) {
        return true;
      }
    }
    return false;
  }

  public toTableRow(cells: NotionRichText[]): Record<string, unknown> {
    return {
      type: "table_row",
      table_row: {
        cells: cells.map((cell) => (cell.length ? cell : this.textToRichText(" "))),
      },
    };
  }

  public trimText(value: string, max = 2000): string {
    const normalized = value.replace(/\s+/g, " ").trim();
    if (normalized.length <= max) {
      return normalized;
    }
    return normalized.slice(0, max - 1) + "…";
  }

  public textToRichText(
    value: string,
    options: { preserveWhitespace?: boolean } = {},
  ): Array<Record<string, unknown>> {
    const normalized = options.preserveWhitespace ? value : this.trimText(value);
    if (!normalized) {
      return [{ type: "text", text: { content: " " } }];
    }
    return this.chunkText(normalized, 1800, options).map((content) => ({ type: "text", text: { content } }));
  }

  private makeDynamicComponent(name: string) {
    return (props: Record<string, unknown>) => {
      const children = props?.children ?? null;
      const lowered = name.toLowerCase();
      if (lowered === "image" || lowered === "img") {
        return React.createElement("img", {
          src: String(props?.src ?? ""),
          alt: String(props?.alt ?? ""),
        });
      }
      if (lowered === "figure") {
        return React.createElement(
          "figure",
          null,
          children as any,
          props?.caption ? React.createElement("figcaption", null, String(props.caption)) : null,
        );
      }
      if (lowered === "code") {
        const codeText = typeof props?.code === "string" ? props.code : String(children ?? "");
        return React.createElement("pre", null, React.createElement("code", null, codeText));
      }
      if (lowered === "table") {
        return React.createElement("table", null, children as any);
      }
      return React.createElement("div", { "data-component": name }, children as any);
    };
  }

  private chunkText(value: string, max = 1800, options: { preserveWhitespace?: boolean } = {}): string[] {
    if (value.length <= max) {
      return [value];
    }
    const parts: string[] = [];
    let remaining = value;
    while (remaining.length > max) {
      if (options.preserveWhitespace) {
        parts.push(remaining.slice(0, max));
        remaining = remaining.slice(max);
        continue;
      }
      let cursor = remaining.lastIndexOf(" ", max);
      if (cursor <= 0) {
        cursor = max;
      }
      parts.push(remaining.slice(0, cursor));
      remaining = remaining.slice(cursor).trimStart();
    }
    if (remaining.length > 0) {
      parts.push(remaining);
    }
    return parts;
  }

  private segmentFromState(state: InlineStyleState, content: string): InlineTextSegment {
    return { content, ...state };
  }

  private equationSegment(expression: string): InlineEquationSegment {
    return { kind: "equation", expression };
  }

  private mergeInlineStyle(state: InlineStyleState, tagName: string): InlineStyleState {
    const t = tagName.toLowerCase();
    return {
      kind: "text",
      bold: state.bold || t === "strong" || t === "b",
      italic: state.italic || t === "em" || t === "i",
      underline: state.underline || t === "u" || t === "ins",
      strikethrough: state.strikethrough || t === "s" || t === "strike" || t === "del",
      code: state.code || t === "code",
    };
  }

  private sameInlineStyle(a: InlineStyleState, b: InlineStyleState): boolean {
    return (
      a.bold === b.bold &&
      a.italic === b.italic &&
      a.underline === b.underline &&
      a.strikethrough === b.strikethrough &&
      a.code === b.code
    );
  }

  private walkNodesToSegments(nodes: AnyNode[], state: InlineStyleState, out: InlineSegment[]): void {
    for (const n of nodes) {
      if (n.type === "text") {
        const data = (n as DomText).data;
        if (data) {
          out.push(this.segmentFromState(state, data));
        }
        continue;
      }
      if (n.type !== "tag") {
        continue;
      }
      const el = n as Element;
      const tag = el.name.toLowerCase();
      const latexExpression = this.extractLatexExpression(el);
      if (latexExpression) {
        out.push(this.equationSegment(latexExpression));
        continue;
      }
      if (tag === "script" || tag === "style") {
        continue;
      }
      if (tag === "annotation") {
        continue;
      }
      if (tag === "br") {
        out.push(this.segmentFromState(state, " "));
        continue;
      }
      const next = this.mergeInlineStyle(state, tag);
      if (el.childNodes?.length) {
        this.walkNodesToSegments(el.childNodes as AnyNode[], next, out);
      }
    }
  }

  private mergeAdjacentSameStyle(segments: InlineSegment[]): InlineSegment[] {
    if (segments.length === 0) {
      return [];
    }
    const out: InlineSegment[] = [{ ...segments[0]! }];
    for (let i = 1; i < segments.length; i += 1) {
      const cur = segments[i]!;
      const prev = out[out.length - 1]!;
      if (prev.kind === "text" && cur.kind === "text" && this.sameInlineStyle(prev, cur)) {
        prev.content += cur.content;
      } else {
        out.push({ ...cur });
      }
    }
    return out;
  }

  private segmentsToNotionRichText(segments: InlineSegment[], options: RichTextFromHtmlOptions = {}): NotionRichText {
    const collapseWs = !options.preserveWhitespace;
    let merged = this.mergeAdjacentSameStyle(segments);
    if (collapseWs) {
      merged = this.mergeAdjacentSameStyle(
        merged.map((s) => {
          if (s.kind !== "text" || s.code) {
            return s;
          }
          return { ...s, content: s.content.replace(/\s+/g, " ") };
        }),
      );
    }
    if (merged.length > 0) {
      const first = merged.find((s) => s.kind === "text");
      const last = [...merged].reverse().find((s) => s.kind === "text");
      if (first && !first.code) {
        first.content = first.content.trimStart();
      }
      if (last && !last.code) {
        last.content = last.content.trimEnd();
      }
    }
    merged = merged.filter((s) => (s.kind === "equation" ? s.expression.length > 0 : s.content.length > 0));

    const parts: Array<InlineSegment | InlineEquationSegment> = [];
    for (const s of merged) {
      if (s.kind === "equation") {
        parts.push(s);
        continue;
      }
      const chunks = this.chunkText(s.content, 1800, {
        preserveWhitespace: options.preserveWhitespace === true || s.code,
      });
      for (const content of chunks) {
        parts.push({ ...s, content });
      }
    }

    let capped = parts;
    if (options.maxTotalChars != null) {
      const max = options.maxTotalChars;
      let total = 0;
      const next: Array<InlineSegment | InlineEquationSegment> = [];
      for (const s of parts) {
        if (total >= max) {
          break;
        }
        const room = max - total;
        const segmentLength = s.kind === "equation" ? s.expression.length : s.content.length;
        if (segmentLength <= room) {
          next.push(s);
          total += segmentLength;
        } else if (s.kind === "text" && room > 1) {
          next.push({ ...s, content: s.content.slice(0, room - 1) + "…" });
          total = max;
          break;
        } else {
          break;
        }
      }
      capped = next;
    }

    if (capped.length === 0) {
      return [{ type: "text", text: { content: " " } }];
    }

    return capped.map((segment) => {
      if (segment.kind === "equation") {
        return { type: "equation", equation: { expression: segment.expression } };
      }
      const { content, bold, italic, underline, strikethrough, code } = segment;
      const item: Record<string, unknown> = { type: "text", text: { content } };
      if (bold || italic || underline || strikethrough || code) {
        item.annotations = { bold, italic, strikethrough, underline, code, color: "default" };
      }
      return item;
    });
  }

  private extractLatexExpression(el: Element): string | null {
    const classValue = String(el.attribs?.class ?? "");
    if (!/\bkatex\b/i.test(classValue)) {
      return null;
    }
    return this.findLatexExpressionInNodes(el.childNodes as AnyNode[]);
  }

  private findLatexExpressionInNodes(nodes: AnyNode[]): string | null {
    for (const node of nodes) {
      if (node.type !== "tag") {
        continue;
      }
      const element = node as Element;
      const tagName = element.name.toLowerCase();
      if (tagName === "annotation") {
        const encoding = String(element.attribs?.encoding ?? "").toLowerCase();
        if (encoding === "application/x-tex") {
          const expression = this.collectTextFromNodes(element.childNodes as AnyNode[]).trim();
          if (expression) {
            return expression;
          }
        }
      }
      if (element.childNodes?.length) {
        const nested = this.findLatexExpressionInNodes(element.childNodes as AnyNode[]);
        if (nested) {
          return nested;
        }
      }
    }
    return null;
  }

  private collectTextFromNodes(nodes: AnyNode[]): string {
    let text = "";
    for (const node of nodes) {
      if (node.type === "text") {
        text += (node as DomText).data ?? "";
        continue;
      }
      if (node.type === "tag") {
        text += this.collectTextFromNodes(((node as Element).childNodes as AnyNode[]) ?? []);
      }
    }
    return text;
  }

  private notionRichTextPlainText(rich: NotionRichText): string {
    return rich.map((item) => String((item.text as { content?: string } | undefined)?.content ?? "")).join("");
  }

  private cheerioElementToRichText(
    node: cheerio.Cheerio<Element>,
    options: RichTextFromHtmlOptions = {},
  ): NotionRichText {
    const el = node.get(0);
    if (!el || el.type !== "tag") {
      return this.textToRichText(node.text(), options);
    }
    const segments: InlineSegment[] = [];
    if (el.childNodes?.length) {
      this.walkNodesToSegments(el.childNodes as AnyNode[], { ...INITIAL_INLINE_STYLE }, segments);
    }
    if (segments.length === 0) {
      return this.textToRichText(node.text(), options);
    }
    return this.segmentsToNotionRichText(segments, options);
  }

  private paragraphFromRichText(richText: NotionRichText): InternalBlock | null {
    if (!richText.length) {
      return null;
    }
    return { kind: "notion", block: { type: "paragraph", paragraph: { rich_text: richText } } };
  }

  private paragraph(text: string): InternalBlock | null {
    return this.paragraphFromRichText(this.textToRichText(text));
  }

  private headingFromRichText(level: 1 | 2 | 3, richText: NotionRichText): InternalBlock {
    if (level === 1) {
      return { kind: "notion", block: { type: "heading_1", heading_1: { rich_text: richText } } };
    }
    if (level === 2) {
      return { kind: "notion", block: { type: "heading_2", heading_2: { rich_text: richText } } };
    }
    return { kind: "notion", block: { type: "heading_3", heading_3: { rich_text: richText } } };
  }

  private codeBlock(code: string, language = "plain text"): InternalBlock {
    return {
      kind: "notion",
      block: {
        type: "code",
        code: {
          language,
          rich_text: this.textToRichText(code, { preserveWhitespace: true }),
        },
      },
    };
  }

  private imageBlock(url: string): InternalBlock | null {
    if (!/^https?:\/\//i.test(url)) {
      return null;
    }
    return {
      kind: "notion",
      block: {
        type: "image",
        image: {
          type: "external",
          external: { url },
        },
      },
    };
  }

  private parseLanguage(classValue: string): string {
    const m = classValue.match(/language-([a-z0-9+#-]+)/i);
    if (!m) {
      return "plain text";
    }
    const detected = m[1].toLowerCase();
    const notionLanguageAliases: Record<string, string> = {
      cpp: "c++",
      cxx: "c++",
      "c#": "c#",
      csharp: "c#",
      sh: "shell",
      shellscript: "shell",
      plaintext: "plain text",
      text: "plain text",
      md: "markdown",
      yml: "yaml",
      js: "javascript",
      ts: "typescript",
    };
    return notionLanguageAliases[detected] ?? detected;
  }

  /**
   * Elements matched by root.find(...) can nest (e.g. p inside li). Parent handlers
   * already emit one block with the full text, so skip inner p/headings to avoid duplicates.
   */
  private isNestedBlockAlreadyCoveredByParent(node: cheerio.Cheerio<Element>, tag: string): boolean {
    if (tag !== "p" && tag !== "h1" && tag !== "h2" && tag !== "h3") {
      return false;
    }
    return node.closest("ul, ol, blockquote, table, pre").length > 0;
  }
}

