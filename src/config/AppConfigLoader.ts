import { readFile } from "node:fs/promises";
import { configSchema, type AppConfig } from "../types.js";

export class AppConfigLoader {
  public async load(configPath: string): Promise<AppConfig> {
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return configSchema.parse(parsed);
  }
}

