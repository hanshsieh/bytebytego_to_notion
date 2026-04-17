import { Client } from "@notionhq/client";
import pThrottle from "p-throttle";
import type { AppConfig, Args, Chapter, ChapterOutcome, InternalBlock, NotionTarget } from "../types.js";
import { ChapterContentService } from "../content/ChapterContentService.js";
import { CancellationController } from "./CancellationController.js";
import { ProgressReporter } from "../progress/ProgressReporter.js";

export class ByteByteGoImporter {
  private readonly contentService = new ChapterContentService();

  public constructor(private readonly cancellation: CancellationController) {}

  public async run(config: AppConfig, args: Args): Promise<void> {
    const databaseId = this.extractDatabaseId(config.notionDatabaseUrl);
    const coursePrefix = this.contentService.getCoursePrefix(config.ebookUrl);
    const notion = this.createNotionClient(config.notionApiKey);

    console.log(`[1/4] Validating Notion database schema: ${databaseId}`);
    let notionTarget = await this.ensureDatabaseSchema(notion, databaseId, args.dryRun);
    console.log("Schema validation passed.");

    console.log(`[2/4] Fetching course entry page: ${config.ebookUrl}`);
    const entryHtml = await this.fetchHtml(config.ebookUrl, config.cookie);
    const chapterLinks = this.contentService.parseChaptersFromHtml(entryHtml, coursePrefix);
    if (chapterLinks.length === 0) {
      throw new Error("No chapter links found. Please verify ebookUrl and cookie.");
    }

    const chapterLinksToProcess = chapterLinks.filter(
      (item) => item.chapter >= args.startChapter && (args.endChapter === null || item.chapter <= args.endChapter),
    );
    const endLabel = args.endChapter === null ? "last" : String(args.endChapter);
    console.log(
      `Found ${chapterLinks.length} chapter links. Processing chapters ${args.startChapter}..${endLabel} (inclusive), total ${chapterLinksToProcess.length}.`,
    );

    const hasChapterGroupInCourse = chapterLinksToProcess.some((item) => typeof item.chapterGroup === "string");
    if (hasChapterGroupInCourse && !notionTarget.hasChapterGroupProperty) {
      if (args.dryRun) {
        throw new Error(
          "Detected chapter group metadata, but Notion database is missing `Chapter Group`. Dry-run mode does not write schema changes.",
        );
      }
      console.log("Detected chapter group metadata. Creating `Chapter Group` select property in Notion database...");
      notionTarget = await this.ensureChapterGroupProperty(notion, notionTarget);
      console.log("Created `Chapter Group` select property.");
    }

    console.log("[3/4] Fetching existing chapters from Notion");
    const existingChapterNumbers = args.dryRun ? new Set<number>() : await this.listExistingChapterNumbers(notion, notionTarget);
    if (args.dryRun) {
      console.log("Dry-run mode: skipping fetch of existing chapters.");
    }

    console.log(
      `[4/4] Processing ${chapterLinksToProcess.length} chapters in parallel${args.dryRun ? " (dry-run)" : ""}...`,
    );
    const progressReporter = args.dryRun ? null : new ProgressReporter();
    progressReporter?.start();

    let outcomes: ChapterOutcome[];
    try {
      outcomes = await Promise.all(
        chapterLinksToProcess.map((fallback) =>
          this.processChapter(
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

    this.printOutcomes(outcomes);
  }

  private printOutcomes(outcomes: ChapterOutcome[]): void {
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

  private async fetchHtml(url: string, cookie: string): Promise<string> {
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

  private extractDatabaseId(notionDatabaseUrl: string): string {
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

  private createNotionClient(auth: string): Client {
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

  private async ensureDatabaseSchema(notion: Client, databaseId: string, dryRun: boolean): Promise<NotionTarget> {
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

    const titleEntries = Object.entries(props).filter(([, prop]) => prop.type === "title");
    if (titleEntries.length === 0) {
      throw new Error("Notion database is missing a title property");
    }
    const [currentTitleName] = titleEntries[0];
    if (currentTitleName !== "Title") {
      if (props.Title && props.Title.type !== "title") {
        throw new Error("Cannot rename title property to `Title` because `Title` already exists with non-title type");
      }
      if (dryRun) {
        throw new Error(
          "Notion title property must be named `Title`, but schema updates are required. Dry-run mode does not write schema changes.",
        );
      }
      const updatePayload = {
        properties: {
          [currentTitleName]: {
            name: "Title",
          },
        },
      };
      if (dataSourceId) {
        await notion.dataSources.update({ data_source_id: dataSourceId, ...updatePayload });
      } else {
        await notion.databases.update({ database_id: databaseId, ...updatePayload });
      }
      props = {
        ...props,
        Title: { type: "title" },
      };
      delete props[currentTitleName];
    }

    const chapterProp = props.Chapter;
    if (chapterProp && chapterProp.type !== "number") {
      throw new Error("Notion database has `Chapter` but it is not type `number`");
    }
    if (!chapterProp) {
      if (dryRun) {
        throw new Error(
          "Notion database is missing `Chapter` (number), but schema updates are required. Dry-run mode does not write schema changes.",
        );
      }
      const updatePayload = {
        properties: {
          Chapter: {
            number: {},
          },
        },
      };
      if (dataSourceId) {
        await notion.dataSources.update({ data_source_id: dataSourceId, ...updatePayload });
      } else {
        await notion.databases.update({ database_id: databaseId, ...updatePayload });
      }
    }

    const chapterGroupProp = props["Chapter Group"];
    if (chapterGroupProp && chapterGroupProp.type !== "select") {
      throw new Error("Notion database has `Chapter Group` but it is not type `select`");
    }

    return {
      databaseId,
      dataSourceId,
      hasChapterGroupProperty: Boolean(chapterGroupProp),
    };
  }

  private async ensureChapterGroupProperty(notion: Client, target: NotionTarget): Promise<NotionTarget> {
    const updatePayload = {
      properties: {
        "Chapter Group": {
          select: {},
        },
      },
    };
    if (target.dataSourceId) {
      await notion.dataSources.update({ data_source_id: target.dataSourceId, ...updatePayload });
    } else {
      await notion.databases.update({ database_id: target.databaseId, ...updatePayload });
    }
    return { ...target, hasChapterGroupProperty: true };
  }

  private async listExistingChapterNumbers(notion: Client, target: NotionTarget): Promise<Set<number>> {
    const existing = new Set<number>();
    if (!target.dataSourceId) {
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

  private async createChapterPage(notion: Client, target: NotionTarget, chapter: Chapter): Promise<{ id: string }> {
    const properties: Record<string, unknown> = {
      Title: {
        title: [
          {
            type: "text",
            text: { content: this.contentService.trimText(chapter.title, 200) },
          },
        ],
      },
      Chapter: {
        number: chapter.chapter,
      },
    };
    if (chapter.chapterGroup) {
      properties["Chapter Group"] = {
        select: {
          name: this.contentService.trimText(chapter.chapterGroup, 100),
        },
      };
    }

    return notion.pages.create({
      parent: target.dataSourceId ? { data_source_id: target.dataSourceId } : { database_id: target.databaseId },
      properties: properties as any,
    });
  }

  private async appendBlocks(
    notion: Client,
    parentId: string,
    blocks: InternalBlock[],
    onBlockProgress?: (completed: number, total: number) => void,
  ): Promise<void> {
    const total = blocks.length;
    for (const [index, block] of blocks.entries()) {
      if (this.cancellation.isCancelled()) {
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

      const [firstRow, ...restRows] = block.rows.map((row) => this.contentService.toTableRow(row));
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
                : [this.contentService.toTableRow(Array.from({ length: block.width }, () => this.contentService.textToRichText(" ")))]) as any,
            },
          },
        ],
      });

      const tableId = tableRes.results[0]?.id;
      if (!tableId) {
        throw new Error(`Failed to obtain table block id (index=${index})`);
      }
      for (let i = 0; i < restRows.length; i += 90) {
        if (this.cancellation.isCancelled()) {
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

  private async processChapter(
    notion: Client,
    target: NotionTarget,
    fallback: Chapter,
    existingChapterNumbers: Set<number>,
    config: AppConfig,
    dryRun: boolean,
    progressReporter: ProgressReporter | null,
  ): Promise<ChapterOutcome> {
    const tag = `[${String(fallback.chapter).padStart(2, "0")}] ${fallback.title}`;
    if (this.cancellation.isCancelled()) {
      return { chapter: fallback, chapterStatus: { status: "cancelled" } };
    }
    // TOC marks paid chapters as free:false for everyone; subscribers still get HTML with a valid cookie.

    let html: string;
    try {
      html = await this.fetchHtml(fallback.url, config.cookie);
    } catch (err) {
      return {
        chapter: fallback,
        chapterStatus: { status: "error", reason: err instanceof Error ? err.message : String(err) },
      };
    }

    if (this.cancellation.isCancelled()) {
      return { chapter: fallback, chapterStatus: { status: "cancelled" } };
    }
    if (this.contentService.isLoginFallbackPage(html)) {
      return {
        chapter: fallback,
        chapterStatus: { status: "error", reason: "Redirected to login page. Please refresh cookie." },
      };
    }

    const chapter = this.contentService.parseChapterMeta(html, fallback);
    const rendered = this.contentService.renderChapterContentFromNextData(html);
    const blocks = this.contentService.htmlToBlocks(rendered ?? html, fallback.url);
    if (!this.contentService.hasMeaningfulBlocks(blocks)) {
      return { chapter, chapterStatus: { status: "error", reason: "No meaningful content blocks found" } };
    }
    if (existingChapterNumbers.has(chapter.chapter)) {
      return { chapter, chapterStatus: { status: "skipped" } };
    }
    if (dryRun) {
      console.log(`${tag}: parsed ${blocks.length} blocks (dry-run)`);
      return { chapter, chapterStatus: { status: "completed" } };
    }
    if (this.cancellation.isCancelled()) {
      return { chapter, chapterStatus: { status: "cancelled" } };
    }

    // Mark as in-progress before awaiting to prevent duplicate writes from concurrent chapters.
    existingChapterNumbers.add(chapter.chapter);
    const progressKey = fallback.url;
    try {
      progressReporter?.register(progressKey, chapter.chapter, chapter.title, blocks.length);
      console.log(`${tag}: creating Notion page...`);
      const page = await this.createChapterPage(notion, target, chapter);
      await this.appendBlocks(notion, page.id, blocks, (done) => {
        progressReporter?.update(progressKey, done);
      });
      console.log(`${tag}: done (${blocks.length} blocks)`);
      return { chapter, chapterStatus: { status: "completed" } };
    } catch (err) {
      existingChapterNumbers.delete(chapter.chapter);
      if (this.cancellation.isCancelled()) {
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
}

