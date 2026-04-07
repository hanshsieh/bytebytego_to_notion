import type { Args } from "../types.js";

export class ArgParser {
  public parse(argv: string[]): Args {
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
        this.printHelp();
        process.exit(0);
      }

      if (arg === "--start-chapter") {
        const parsed = this.parseNonNegativeInteger(argv[i + 1], "--start-chapter");
        startChapter = parsed;
        i += 1;
        continue;
      }

      if (arg === "--end-chapter") {
        const parsed = this.parseNonNegativeInteger(argv[i + 1], "--end-chapter");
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

  private printHelp(): void {
    console.log(
      "Usage: npm start -- [--config ./config.json] [--dry-run] [--start-chapter 0] [--end-chapter 30]",
    );
  }

  private parseNonNegativeInteger(raw: string | undefined, flag: string): number {
    if (!raw) {
      throw new Error(`${flag} requires an integer value`);
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new Error(`${flag} must be an integer >= 0`);
    }
    return parsed;
  }
}

