# ByteByteGo Ebook to Notion

This CLI downloads ByteByteGo ebook chapters and archives them into a Notion database.

## Requirements

- Node.js 20+ (required by dependencies)
- A Notion integration token
- A Notion database with:
  - `Title` (type: `title`)
  - `Chapter` (type: `number`)
- A valid authenticated ByteByteGo cookie

## Setup

1. Install dependencies:

```bash
npm install
```

2. Create config:

```bash
copy config.example.json config.json
```

3. Fill `config.json`:

- `notionDatabaseUrl`
- `ebookUrl`
- `notionApiKey`
- `cookie`

## Usage

- Dry run (read + validate only):

```bash
npx tsx src/index.ts --config ./config.json --dry-run
```

- Write to Notion:

```bash
npx tsx src/index.ts --config ./config.json
```

  Notion API traffic is throttled to at most 3 requests per second (integration rate limit) using [`p-throttle`](https://github.com/sindresorhus/p-throttle).

  While writing, the CLI prints each in-flight chapter every 5 seconds as `done/total` blocks (e.g. `[07] Title: 5/20`). Chapters that finished as completed, skipped, or cancelled are omitted from these lines.

- Start from a specific chapter:

```bash
npx tsx src/index.ts --config ./config.json --start-chapter 12
```

- Process a chapter range (inclusive):

```bash
npx tsx src/index.ts --config ./config.json --start-chapter 5 --end-chapter 12
```
