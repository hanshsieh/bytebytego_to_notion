import { z } from "zod";

export type Args = {
  configPath: string;
  dryRun: boolean;
  startChapter: number;
  endChapter: number | null;
};

export const configSchema = z.object({
  notionDatabaseUrl: z.url(),
  ebookUrl: z.url(),
  notionApiKey: z.string().min(1),
  cookie: z.string().min(1),
});

export type AppConfig = z.infer<typeof configSchema>;

export type Chapter = {
  chapter: number;
  title: string;
  url: string;
  isFree: boolean | null;
  chapterGroup: string | null;
};

export type NotionTarget = {
  databaseId: string;
  dataSourceId: string | null;
  hasChapterGroupProperty: boolean;
};

export type NotionRichText = Array<Record<string, unknown>>;

export type InternalBlock =
  | { kind: "notion"; block: Record<string, unknown> }
  | {
      kind: "table";
      width: number;
      hasColumnHeader: boolean;
      rows: NotionRichText[][];
    };

export type ChapterStatus =
  | { status: "completed" }
  | { status: "skipped" }
  | { status: "cancelled" }
  | { status: "error"; reason: string };

export type ChapterOutcome = {
  chapter: Chapter;
  chapterStatus: ChapterStatus;
};

