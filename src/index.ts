import { Client } from "@notionhq/client";
import * as cheerio from "cheerio";
import pThrottle from "p-throttle";
import type { AnyNode, Element, Text as DomText } from "domhandler";
import { readFile } from "node:fs/promises";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { z } from "zod";

type Args = {
  configPath: string;
  dryRun: boolean;
  startChapter: number;
  endChapter: number | null;
};

const configSchema = z.object({
  notionDatabaseUrl: z.url(),
  ebookUrl: z.url(),
  notionApiKey: z.string().min(1),
  cookie: z.string().min(1),
});

type AppConfig = z.infer<typeof configSchema>;

type Chapter = {
  chapter: number;
  title: string;
  url: string;
  isFree: boolean | null;
};

type NotionTarget = {
  databaseId: string;
  dataSourceId: string | null;
};

type NotionRichText = Array<Record<string, unknown>>;

type InternalBlock =
  | { kind: "notion"; block: Record<string, unknown> }
  | {
      kind: "table";
      width: number;
      hasColumnHeader: boolean;
      rows: NotionRichText[][];
    };

type ChapterStatus =
  | { status: "completed" }
  | { status: "skipped" }
  | { status: "cancelled" }
  | { status: "error"; reason: string };

type ChapterOutcome = {
  chapter: Chapter;
  chapterStatus: ChapterStatus;
};

type ActiveChapterProgress = {
  chapterNum: number;
  title: string;
  done: number;
  total: number;
};

const PROGRESS_TICK_MS = 5000;

function createProgressReporter() {
  const active = new Map<string, ActiveChapterProgress>();
  let interval: ReturnType<typeof setInterval> | null = null;

  const tick = (): void => {
    if (active.size === 0) {
      return;
    }
    const rows = [...active.values()].sort((a, b) => a.chapterNum - b.chapterNum);
    for (const row of rows) {
      const label = `[${String(row.chapterNum).padStart(2, "0")}] ${row.title}`;
      console.log(`${label}: ${row.done}/${row.total}`);
    }
  };

  return {
    start(): void {
      if (interval !== null) {
        return;
      }
      interval = setInterval(tick, PROGRESS_TICK_MS);
    },
    stop(): void {
      if (interval !== null) {
        clearInterval(interval);
        interval = null;
      }
    },
    register(key: string, chapterNum: number, title: string, total: number): void {
      active.set(key, { chapterNum, title, done: 0, total });
    },
    update(key: string, done: number): void {
      const row = active.get(key);
      if (row) {
        row.done = done;
      }
    },
    unregister(key: string): void {
      active.delete(key);
    },
  };
}

let isCancelled = false;

function parseArgs(argv: string[]): Args {
  let configPath = "./config.json";
  let dryRun = false;
  let startChapter = 0;
  let endChapter: number | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }

    if (arg === "--config") {
      const value = argv[i + 1];
      if (!value) {
        throw new Error("--config requires a file path");
      }
      configPath = value;
      i += 1;
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: npm start -- [--config ./config.json] [--dry-run] [--start-chapter 0] [--end-chapter 30]",
      );
      process.exit(0);
    }

    if (arg === "--start-chapter") {
      const value = argv[i + 1];
      if (!value) {
        throw new Error("--start-chapter requires an integer value");
      }
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error("--start-chapter must be an integer >= 0");
      }
      startChapter = parsed;
      i += 1;
      continue;
    }

    if (arg === "--end-chapter") {
      const value = argv[i + 1];
      if (!value) {
        throw new Error("--end-chapter requires an integer value");
      }
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error("--end-chapter must be an integer >= 0");
      }
      endChapter = parsed;
      i += 1;
      continue;
    }

    if (!arg.startsWith("-")) {
      configPath = arg;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  if (endChapter !== null && endChapter < startChapter) {
    throw new Error("--end-chapter must be greater than or equal to --start-chapter");
  }

  return { configPath, dryRun, startChapter, endChapter };
}

async function loadConfig(configPath: string): Promise<AppConfig> {
  const raw = await readFile(configPath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  return configSchema.parse(parsed);
}

function extractDatabaseId(notionDatabaseUrl: string): string {
  const url = new URL(notionDatabaseUrl);

  const pathMatches = url.pathname.match(/[a-f0-9]{32}/gi) ?? [];
  if (pathMatches.length > 0) {
    return pathMatches[pathMatches.length - 1];
  }

  const v = url.searchParams.get("v");
  if (v && /^[a-f0-9]{32}$/i.test(v)) {
    return v;
  }

  throw new Error(`Failed to parse database id from Notion URL: ${notionDatabaseUrl}`);
}

function getCoursePrefix(ebookUrl: string): string {
  const url = new URL(ebookUrl);
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

async function fetchHtml(url: string, cookie: string): Promise<string> {
  const res = await fetch(url, {
    headers: {
      Cookie: cookie,
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml",
      Referer: "https://bytebytego.com/",
    },
  });

  if (!res.ok) {
    throw new Error(`Failed to fetch page: ${url} (${res.status} ${res.statusText})`);
  }

  return res.text();
}

function isLoginFallbackPage(html: string): boolean {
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

function parseChaptersFromHtml(html: string, coursePrefix: string): Chapter[] {
  const $ = cheerio.load(html);
  const nextDataRaw = $("script#__NEXT_DATA__").html();
  if (nextDataRaw) {
    try {
      const nextData = JSON.parse(nextDataRaw) as {
        props?: {
          pageProps?: { toc?: Array<{ chapter?: number; title?: string; id?: string; free?: boolean }> };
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

  const urls = [...firstPos.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([url]) => url)
    .filter((url) => !url.endsWith("/system-design-interview"));

  const chapters: Chapter[] = urls.map((url, index) => {
    const slug = url.split("/").pop() ?? `chapter-${index}`;
    return {
      chapter: index,
      title: slug
        .split("-")
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(" "),
      url,
      isFree: null,
    };
  });

  return chapters;
}

function parseChapterMeta(html: string, fallback: Chapter): Chapter {
  const $ = cheerio.load(html);

  const h1 = $("main h1").first().text().trim() || $("h1").first().text().trim();
  let title = h1 || fallback.title;
  let chapter = fallback.chapter;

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

function renderChapterContentFromNextData(html: string): string | null {
  const $ = cheerio.load(html);
  const nextDataRaw = $("script#__NEXT_DATA__").html();
  if (!nextDataRaw) {
    return null;
  }

  let code = "";
  try {
    const nextData = JSON.parse(nextDataRaw) as {
      props?: { pageProps?: { code?: string } };
    };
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

    const makeDynamicComponent = (name: string) => (props: Record<string, unknown>) => {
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
          props?.caption
            ? React.createElement("figcaption", null, String(props.caption))
            : null,
        );
      }
      if (lowered === "code") {
        const codeText =
          typeof props?.code === "string" ? props.code : String(children ?? "");
        return React.createElement(
          "pre",
          null,
          React.createElement("code", null, codeText),
        );
      }
      if (lowered === "table") {
        return React.createElement("table", null, children as any);
      }
      return React.createElement("div", { "data-component": name }, children as any);
    };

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
      dynamicComponents[name] = makeDynamicComponent(name);
    }

    // Extract component names from compiled MDX guard calls like fn("Figure",!0)
    const requiredReg = /[A-Za-z_$][A-Za-z0-9_$]*\("([A-Z][A-Za-z0-9_]*)",!0\)/g;
    let matched = requiredReg.exec(code);
    while (matched) {
      const name = matched[1];
      if (!dynamicComponents[name]) {
        dynamicComponents[name] = makeDynamicComponent(name);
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

function trimText(value: string, max = 2000): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= max) {
    return normalized;
  }
  return normalized.slice(0, max - 1) + "…";
}

function chunkText(
  value: string,
  max = 1800,
  options: { preserveWhitespace?: boolean } = {},
): string[] {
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

type InlineSegment = {
  content: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  code: boolean;
};

type InlineStyleState = Omit<InlineSegment, "content">;

function segmentFromState(state: InlineStyleState, content: string): InlineSegment {
  return { content, ...state };
}

function mergeInlineStyle(state: InlineStyleState, tagName: string): InlineStyleState {
  const t = tagName.toLowerCase();
  return {
    bold: state.bold || t === "strong" || t === "b",
    italic: state.italic || t === "em" || t === "i",
    underline: state.underline || t === "u" || t === "ins",
    strikethrough: state.strikethrough || t === "s" || t === "strike" || t === "del",
    code: state.code || t === "code",
  };
}

function sameInlineStyle(a: InlineStyleState, b: InlineStyleState): boolean {
  return (
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.strikethrough === b.strikethrough &&
    a.code === b.code
  );
}

const INITIAL_INLINE_STYLE: InlineStyleState = {
  bold: false,
  italic: false,
  underline: false,
  strikethrough: false,
  code: false,
};

function walkNodesToSegments(
  nodes: AnyNode[],
  state: InlineStyleState,
  out: InlineSegment[],
): void {
  for (const n of nodes) {
    if (n.type === "text") {
      const data = (n as DomText).data;
      if (data) {
        out.push(segmentFromState(state, data));
      }
      continue;
    }
    if (n.type !== "tag") {
      continue;
    }
    const el = n as Element;
    const tag = el.name.toLowerCase();
    if (tag === "script" || tag === "style") {
      continue;
    }
    if (tag === "br") {
      out.push(segmentFromState(state, " "));
      continue;
    }
    const next = mergeInlineStyle(state, tag);
    if (el.childNodes?.length) {
      walkNodesToSegments(el.childNodes as AnyNode[], next, out);
    }
  }
}

function mergeAdjacentSameStyle(segments: InlineSegment[]): InlineSegment[] {
  if (segments.length === 0) {
    return [];
  }
  const out: InlineSegment[] = [{ ...segments[0]! }];
  for (let i = 1; i < segments.length; i++) {
    const cur = segments[i]!;
    const prev = out[out.length - 1]!;
    if (sameInlineStyle(prev, cur)) {
      prev.content += cur.content;
    } else {
      out.push({ ...cur });
    }
  }
  return out;
}

type RichTextFromHtmlOptions = {
  preserveWhitespace?: boolean;
  maxTotalChars?: number;
};

function segmentsToNotionRichText(
  segments: InlineSegment[],
  options: RichTextFromHtmlOptions = {},
): NotionRichText {
  const collapseWs = !options.preserveWhitespace;
  let merged = mergeAdjacentSameStyle(segments);
  if (collapseWs) {
    merged = mergeAdjacentSameStyle(
      merged.map((s) => ({
        ...s,
        content: s.code ? s.content : s.content.replace(/\s+/g, " "),
      })),
    );
  }
  if (merged.length > 0) {
    const first = merged[0]!;
    const last = merged[merged.length - 1]!;
    if (!first.code) {
      first.content = first.content.trimStart();
    }
    if (!last.code) {
      last.content = last.content.trimEnd();
    }
  }
  merged = merged.filter((s) => s.content.length > 0);

  const parts: InlineSegment[] = [];
  for (const s of merged) {
    const chunks = chunkText(s.content, 1800, {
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
    const next: InlineSegment[] = [];
    for (const s of parts) {
      if (total >= max) {
        break;
      }
      const room = max - total;
      if (s.content.length <= room) {
        next.push(s);
        total += s.content.length;
      } else if (room > 1) {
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

  return capped.map(({ content, bold, italic, underline, strikethrough, code }) => {
    const item: Record<string, unknown> = {
      type: "text",
      text: { content },
    };
    if (bold || italic || underline || strikethrough || code) {
      item.annotations = {
        bold,
        italic,
        strikethrough,
        underline,
        code,
        color: "default",
      };
    }
    return item;
  });
}

function notionRichTextPlainText(rich: NotionRichText): string {
  return rich
    .map((item) => String((item.text as { content?: string } | undefined)?.content ?? ""))
    .join("");
}

function cheerioElementToRichText(
  node: cheerio.Cheerio<Element>,
  options: RichTextFromHtmlOptions = {},
): NotionRichText {
  const el = node.get(0);
  if (!el || el.type !== "tag") {
    return textToRichText(node.text(), options);
  }
  const segments: InlineSegment[] = [];
  if (el.childNodes?.length) {
    walkNodesToSegments(el.childNodes as AnyNode[], { ...INITIAL_INLINE_STYLE }, segments);
  }
  if (segments.length === 0) {
    return textToRichText(node.text(), options);
  }
  return segmentsToNotionRichText(segments, options);
}

function textToRichText(
  value: string,
  options: { preserveWhitespace?: boolean } = {},
): Array<Record<string, unknown>> {
  const normalized = options.preserveWhitespace ? value : trimText(value);
  if (!normalized) {
    return [{ type: "text", text: { content: " " } }];
  }
  return chunkText(normalized, 1800, options).map((content) => ({
    type: "text",
    text: { content },
  }));
}

function paragraphFromRichText(richText: NotionRichText): InternalBlock | null {
  if (!richText.length) {
    return null;
  }
  return {
    kind: "notion",
    block: {
      type: "paragraph",
      paragraph: { rich_text: richText },
    },
  };
}

function paragraph(text: string): InternalBlock | null {
  return paragraphFromRichText(textToRichText(text));
}

function headingFromRichText(level: 1 | 2 | 3, richText: NotionRichText): InternalBlock {
  if (level === 1) {
    return {
      kind: "notion",
      block: {
        type: "heading_1",
        heading_1: { rich_text: richText },
      },
    };
  }
  if (level === 2) {
    return {
      kind: "notion",
      block: {
        type: "heading_2",
        heading_2: { rich_text: richText },
      },
    };
  }
  return {
    kind: "notion",
    block: {
      type: "heading_3",
      heading_3: { rich_text: richText },
    },
  };
}

function codeBlock(code: string, language = "plain text"): InternalBlock {
  return {
    kind: "notion",
    block: {
      type: "code",
      code: {
        language,
        rich_text: textToRichText(code, { preserveWhitespace: true }),
      },
    },
  };
}

function imageBlock(url: string): InternalBlock | null {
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

function parseLanguage(classValue: string): string {
  const m = classValue.match(/language-([a-z0-9+#-]+)/i);
  if (!m) {
    return "plain text";
  }
  return m[1].toLowerCase();
}

/**
 * Elements matched by root.find(...) can nest (e.g. p inside li). Parent handlers
 * already emit one block with the full text, so skip inner p/headings to avoid duplicates.
 */
function isNestedBlockAlreadyCoveredByParent(
  node: cheerio.Cheerio<Element>,
  tag: string,
): boolean {
  if (tag !== "p" && tag !== "h1" && tag !== "h2" && tag !== "h3") {
    return false;
  }
  return (
    node.closest("ul, ol, blockquote, table, pre").length > 0
  );
}

function htmlToBlocks(html: string, baseUrl: string): InternalBlock[] {
  const $ = cheerio.load(html);
  const main =
    $("main article").first() ||
    $("article").first() ||
    $("main").first() ||
    $("body").first();

  const root = main.length ? main : $("body").first();
  const blocks: InternalBlock[] = [];

  const pushParagraph = (value: string): void => {
    const block = paragraph(value);
    if (block) {
      blocks.push(block);
    }
  };

  const pushParagraphFromElement = (el: cheerio.Cheerio<Element>): void => {
    const block = paragraphFromRichText(cheerioElementToRichText(el));
    if (block) {
      blocks.push(block);
    }
  };

  root.find("script, style, nav, footer, aside").remove();

  root.find("h1, h2, h3, pre, img, table, blockquote, hr, p, ul, ol").each((_, el) => {
    const node = $(el);
    const tag = (el.tagName || "").toLowerCase();

    if (isNestedBlockAlreadyCoveredByParent(node, tag)) {
      return;
    }

    if (tag === "h1" || tag === "h2" || tag === "h3") {
      const level = tag === "h1" ? 1 : tag === "h2" ? 2 : 3;
      const rich = cheerioElementToRichText(node);
      const merged = notionRichTextPlainText(rich).trim();
      if (merged) {
        blocks.push(headingFromRichText(level, rich));
      }
      return;
    }

    if (tag === "p") {
      pushParagraphFromElement(node);
      return;
    }

    if (tag === "blockquote") {
      const rich = cheerioElementToRichText(node, { maxTotalChars: 2000 });
      const merged = notionRichTextPlainText(rich).trim();
      if (merged) {
        blocks.push({
          kind: "notion",
          block: {
            type: "quote",
            quote: { rich_text: rich },
          },
        });
      }
      return;
    }

    if (tag === "hr") {
      blocks.push({
        kind: "notion",
        block: { type: "divider", divider: {} },
      });
      return;
    }

    if (tag === "pre") {
      const codeNode = node.find("code").first();
      const text = (codeNode.length ? codeNode.text() : node.text()).trim();
      if (!text) {
        return;
      }
      const language = parseLanguage(codeNode.attr("class") ?? node.attr("class") ?? "");
      blocks.push(codeBlock(text, language));
      return;
    }

    if (tag === "img") {
      const src = node.attr("src");
      if (!src) {
        return;
      }
      const url = new URL(src, baseUrl).toString();
      const block = imageBlock(url);
      if (block) {
        blocks.push(block);
      }
      return;
    }

    if (tag === "ul" || tag === "ol") {
      node.children("li").each((__, li) => {
        const liNode = $(li);
        const rich = cheerioElementToRichText(liNode, { maxTotalChars: 2000 });
        const merged = notionRichTextPlainText(rich).trim();
        if (!merged) {
          return;
        }
        blocks.push({
          kind: "notion",
          block: tag === "ul"
            ? {
                type: "bulleted_list_item",
                bulleted_list_item: { rich_text: rich },
              }
            : {
                type: "numbered_list_item",
                numbered_list_item: { rich_text: rich },
              },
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
            const cellRich = cheerioElementToRichText($(cell), { maxTotalChars: 2000 });
            const cellPlain = notionRichTextPlainText(cellRich).trim();
            row.push(cellPlain ? cellRich : textToRichText(" "));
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
              padded.push(textToRichText(" "));
            }
            return padded;
          }),
        });
      }
      return;
    }
  });

  if (blocks.length === 0) {
    pushParagraph(root.text());
  }

  return blocks;
}

function toTableRow(cells: NotionRichText[]): Record<string, unknown> {
  return {
    type: "table_row",
    table_row: {
      cells: cells.map((cell) => (cell.length ? cell : textToRichText(" "))),
    },
  };
}

function hasMeaningfulBlocks(blocks: InternalBlock[]): boolean {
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
    const texts = paragraph?.rich_text ?? [];
    const merged = texts
      .map((item) => item?.text?.content ?? "")
      .join("")
      .trim();
    if (merged.length > 0) {
      return true;
    }
  }
  return false;
}

/** Notion integration tier is capped at ~3 requests per second; throttle all HTTP calls via custom fetch. */
function createNotionClient(auth: string): Client {
  type NotionClientOptions = NonNullable<ConstructorParameters<typeof Client>[0]>;
  type NotionFetch = NonNullable<NotionClientOptions["fetch"]>;
  const baseFetch = globalThis.fetch.bind(globalThis) as NotionFetch;
  const limitedFetch = pThrottle({
    limit: 3,
    interval: 1000,
    strict: true,
  })((url, init) => baseFetch(url, init)) as NotionFetch;
  return new Client({ auth, fetch: limitedFetch });
}

async function ensureDatabaseSchema(
  notion: Client,
  databaseId: string,
): Promise<NotionTarget> {
  const db = await notion.databases.retrieve({ database_id: databaseId });
  if (db.object !== "database") {
    throw new Error("The specified Notion object is not a database");
  }

  let props: Record<string, { type: string }> | null = null;
  let dataSourceId: string | null = null;

  if ("properties" in db && db.properties) {
    props = db.properties as Record<string, { type: string }>;
  } else if ("data_sources" in db && Array.isArray(db.data_sources) && db.data_sources.length > 0) {
    const dsId = db.data_sources[0].id;
    dataSourceId = dsId;
    const ds = await notion.dataSources.retrieve({ data_source_id: dsId });
    props = ds.properties as Record<string, { type: string }>;
  }

  if (!props) {
    throw new Error("Failed to read properties from Notion database/data source");
  }

  const titleProp = props.Title;
  if (!titleProp || titleProp.type !== "title") {
    throw new Error("Notion database is missing `Title` or it is not type `title`");
  }

  const chapterProp = props.Chapter;
  if (!chapterProp || chapterProp.type !== "number") {
    throw new Error("Notion database is missing `Chapter` or it is not type `number`");
  }

  return {
    databaseId,
    dataSourceId,
  };
}

async function createChapterPage(
  notion: Client,
  target: NotionTarget,
  chapter: Chapter,
): Promise<{ id: string }> {
  return notion.pages.create({
    parent: target.dataSourceId
      ? { data_source_id: target.dataSourceId }
      : { database_id: target.databaseId },
    properties: {
      Title: {
        title: [
          {
            type: "text",
            text: { content: trimText(chapter.title, 200) },
          },
        ],
      },
      Chapter: {
        number: chapter.chapter,
      },
    },
  });
}

async function listExistingChapterNumbers(
  notion: Client,
  target: NotionTarget,
): Promise<Set<number>> {
  const existing = new Set<number>();
  if (!target.dataSourceId) {
    // New Notion API reads database rows via data source query.
    // If no data source id is available, we cannot pre-scan existing rows safely.
    return existing;
  }

  let hasMore = true;
  let cursor: string | undefined;

  while (hasMore) {
    const response = await notion.dataSources.query({
      data_source_id: target.dataSourceId,
      page_size: 100,
      start_cursor: cursor,
    });

    for (const page of response.results) {
      if (!("properties" in page)) {
        continue;
      }
      const props = page.properties as Record<string, { type: string; number?: number | null }>;
      const chapterProp = props.Chapter;
      if (chapterProp?.type === "number" && typeof chapterProp.number === "number") {
        existing.add(chapterProp.number);
      }
    }

    hasMore = response.has_more;
    cursor = response.next_cursor ?? undefined;
  }

  return existing;
}

async function appendBlocks(
  notion: Client,
  parentId: string,
  blocks: InternalBlock[],
  onBlockProgress?: (completed: number, total: number) => void,
): Promise<void> {
  const total = blocks.length;
  for (const [index, block] of blocks.entries()) {
    if (isCancelled) {
      throw new Error("Cancelled");
    }

    if (block.kind === "notion") {
      const children = [block.block].filter(Boolean);
      if (children.length === 0) {
        onBlockProgress?.(index + 1, total);
        continue;
      }
      await notion.blocks.children.append({
        block_id: parentId,
        children: children as any,
      });
      onBlockProgress?.(index + 1, total);
      continue;
    }

    const [firstRow, ...restRows] = block.rows.map((row) => toTableRow(row));

    const tableRes = await notion.blocks.children.append({
      block_id: parentId,
      children: [
        {
          type: "table",
          table: {
            table_width: block.width,
            has_column_header: block.hasColumnHeader,
            has_row_header: false,
            children: (firstRow
              ? [firstRow]
              : [toTableRow(Array.from({ length: block.width }, () => textToRichText(" ")))]) as any,
          },
        },
      ],
    });

    const tableId = tableRes.results[0]?.id;
    if (!tableId) {
      throw new Error(`Failed to obtain table block id (index=${index})`);
    }

    for (let i = 0; i < restRows.length; i += 90) {
      if (isCancelled) {
        throw new Error("Cancelled");
      }
      const chunk = restRows.slice(i, i + 90);
      if (chunk.length === 0) {
        continue;
      }
      await notion.blocks.children.append({
        block_id: tableId,
        children: chunk as any,
      });
    }
    onBlockProgress?.(index + 1, total);
  }
}

async function processChapter(
  notion: Client,
  target: NotionTarget,
  fallback: Chapter,
  existingChapterNumbers: Set<number>,
  config: AppConfig,
  dryRun: boolean,
  progressReporter: ReturnType<typeof createProgressReporter> | null,
): Promise<ChapterOutcome> {
  const tag = `[${String(fallback.chapter).padStart(2, "0")}] ${fallback.title}`;

  if (isCancelled) {
    return { chapter: fallback, chapterStatus: { status: "cancelled" } };
  }

  if (fallback.isFree === false) {
    return {
      chapter: fallback,
      chapterStatus: { status: "error", reason: "Non-free chapter, cannot access without subscription" },
    };
  }

  let html: string;
  try {
    html = await fetchHtml(fallback.url, config.cookie);
  } catch (err) {
    return {
      chapter: fallback,
      chapterStatus: { status: "error", reason: err instanceof Error ? err.message : String(err) },
    };
  }

  if (isCancelled) {
    return { chapter: fallback, chapterStatus: { status: "cancelled" } };
  }

  if (isLoginFallbackPage(html)) {
    return {
      chapter: fallback,
      chapterStatus: { status: "error", reason: "Redirected to login page. Please refresh cookie." },
    };
  }

  const chapter = parseChapterMeta(html, fallback);
  const rendered = renderChapterContentFromNextData(html);
  const blocks = htmlToBlocks(rendered ?? html, fallback.url);

  if (!hasMeaningfulBlocks(blocks)) {
    return {
      chapter,
      chapterStatus: { status: "error", reason: "No meaningful content blocks found" },
    };
  }

  if (existingChapterNumbers.has(chapter.chapter)) {
    return { chapter, chapterStatus: { status: "skipped" } };
  }

  if (dryRun) {
    console.log(`${tag}: parsed ${blocks.length} blocks (dry-run)`);
    return { chapter, chapterStatus: { status: "completed" } };
  }

  if (isCancelled) {
    return { chapter, chapterStatus: { status: "cancelled" } };
  }

  // Mark as in-progress before awaiting to prevent duplicate writes from concurrent chapters
  existingChapterNumbers.add(chapter.chapter);

  const progressKey = fallback.url;

  try {
    if (progressReporter) {
      progressReporter.register(progressKey, chapter.chapter, chapter.title, blocks.length);
    }
    console.log(`${tag}: creating Notion page...`);
    const page = await createChapterPage(notion, target, chapter);
    await appendBlocks(notion, page.id, blocks, (done, total) => {
      progressReporter?.update(progressKey, done);
    });
    console.log(`${tag}: done (${blocks.length} blocks)`);
    return { chapter, chapterStatus: { status: "completed" } };
  } catch (err) {
    existingChapterNumbers.delete(chapter.chapter);
    if (isCancelled) {
      return { chapter, chapterStatus: { status: "cancelled" } };
    }
    return {
      chapter,
      chapterStatus: { status: "error", reason: err instanceof Error ? err.message : String(err) },
    };
  } finally {
    progressReporter?.unregister(progressKey);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = await loadConfig(args.configPath);
  const databaseId = extractDatabaseId(config.notionDatabaseUrl);
  const coursePrefix = getCoursePrefix(config.ebookUrl);

  const notion = createNotionClient(config.notionApiKey);

  console.log(`[1/4] Validating Notion database schema: ${databaseId}`);
  const notionTarget = await ensureDatabaseSchema(notion, databaseId);
  console.log("Schema validation passed.");

  console.log(`[2/4] Fetching course entry page: ${config.ebookUrl}`);
  const entryHtml = await fetchHtml(config.ebookUrl, config.cookie);
  const chapterLinks = parseChaptersFromHtml(entryHtml, coursePrefix);
  if (chapterLinks.length === 0) {
    throw new Error("No chapter links found. Please verify ebookUrl and cookie.");
  }
  const chapterLinksToProcess = chapterLinks.filter(
    (item) =>
      item.chapter >= args.startChapter &&
      (args.endChapter === null || item.chapter <= args.endChapter),
  );
  const endLabel = args.endChapter === null ? "last" : String(args.endChapter);
  console.log(
    `Found ${chapterLinks.length} chapter links. Processing chapters ${args.startChapter}..${endLabel} (inclusive), total ${chapterLinksToProcess.length}.`,
  );

  console.log(`[3/4] Fetching existing chapters from Notion`);
  const existingChapterNumbers = args.dryRun
    ? new Set<number>()
    : await listExistingChapterNumbers(notion, notionTarget);
  if (args.dryRun) {
    console.log("Dry-run mode: skipping fetch of existing chapters.");
  }

  process.on("SIGINT", () => {
    if (!isCancelled) {
      isCancelled = true;
      process.stdout.write("\n");
      console.log("Cancellation requested. Waiting for in-progress operations to settle...");
      console.log("Press Ctrl+C again to force exit.");
    } else {
      process.exit(1);
    }
  });

  console.log(
    `[4/4] Processing ${chapterLinksToProcess.length} chapters in parallel${args.dryRun ? " (dry-run)" : ""}...`,
  );

  const progressReporter = args.dryRun ? null : createProgressReporter();
  progressReporter?.start();

  let outcomes: ChapterOutcome[];
  try {
    outcomes = await Promise.all(
      chapterLinksToProcess.map((fallback) =>
        processChapter(
          notion,
          notionTarget,
          fallback,
          existingChapterNumbers,
          config,
          args.dryRun,
          progressReporter,
        ),
      ),
    );
  } finally {
    progressReporter?.stop();
  }

  console.log("\n=== Results ===");
  for (const { chapter, chapterStatus } of outcomes) {
    const label = `[${String(chapter.chapter).padStart(2, "0")}] ${chapter.title}`;
    switch (chapterStatus.status) {
      case "completed":
        console.log(`${label}: Completed`);
        break;
      case "skipped":
        console.log(`${label}: Skipped`);
        break;
      case "cancelled":
        console.log(`${label}: Cancelled`);
        break;
      case "error":
        console.log(`${label}: Error (Reason: ${chapterStatus.reason})`);
        break;
    }
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Execution failed: ${message}`);
  process.exitCode = 1;
});
