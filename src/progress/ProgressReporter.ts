type ActiveChapterProgress = {
  chapterNum: number;
  title: string;
  done: number;
  total: number;
};

const PROGRESS_TICK_MS = 5000;

export class ProgressReporter {
  private readonly active = new Map<string, ActiveChapterProgress>();
  private interval: ReturnType<typeof setInterval> | null = null;

  public start(): void {
    if (this.interval !== null) {
      return;
    }
    this.interval = setInterval(() => this.tick(), PROGRESS_TICK_MS);
  }

  public stop(): void {
    if (this.interval !== null) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  public register(key: string, chapterNum: number, title: string, total: number): void {
    this.active.set(key, { chapterNum, title, done: 0, total });
  }

  public update(key: string, done: number): void {
    const row = this.active.get(key);
    if (row) {
      row.done = done;
    }
  }

  public unregister(key: string): void {
    this.active.delete(key);
  }

  private tick(): void {
    if (this.active.size === 0) {
      return;
    }
    const rows = [...this.active.values()].sort((a, b) => a.chapterNum - b.chapterNum);
    for (const row of rows) {
      const label = `[${String(row.chapterNum).padStart(2, "0")}] ${row.title}`;
      console.log(`${label}: ${row.done}/${row.total}`);
    }
  }
}

