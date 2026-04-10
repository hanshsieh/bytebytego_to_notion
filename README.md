# ByteByteGo Ebook to Notion

This CLI downloads ByteByteGo ebook chapters and archives them into a Notion database
so that you can take notes and add your own insights.

## Requirements

- Node.js 20+
- A Notion integration token
- A valid authenticated ByteByteGo cookie

## Setup

1. Install dependencies:

```bash
npm install
```

2. Create config:

```bash
cp config.example.json config.json
```

3. Fill `config.json`:

- `notionDatabaseUrl`
  It should be a link to a Notion database. On startup, the CLI validates and normalizes schema:
  - If the title property exists but is not named `Title`, it is renamed to `Title`.
  - If `Chapter` exists but is not type `number`, the CLI fails fast with an error.
  - If `Chapter` is missing, it is created as type `number`.
- `ebookUrl`
  ByteByteGo ebook URL, such as `https://bytebytego.com/courses/system-design-interview`
- `notionApiKey`
  - Go to [Notion Internal Integration](https://www.notion.so/profile/integrations) to create a new integration.  
  - Allow the integration to access the database.
  - Copy the integration secret
- `cookie`
  - Go to the ByteByteGo ebook URL.
  - Log in.
  - Open your browser developer tools (`F12`).
  - Go to the *Network* tab.
  - Clear the existing network logs, and refresh the page (F5)
  - Select the first network log, and copy the `Cookie` in the request header.

## Usage

- Show help:

```bash
npm run start -- --help
```

- Dry run (read + validate only):

```bash
npm run start -- --config ./config.json --dry-run
```

- Write to Notion:

```bash
npm run start -- --config ./config.json
```

  Notion API traffic is throttled to at most 3 requests per second (integration rate limit).  
  To abort the process, press `Ctrl + C` and wait a few seconds for graceful shutdown.  
  If a chapter already exists in the database (by the `Chapter` column), it will be skipped.

- Start from a specific chapter:

```bash
npm run start -- --config ./config.json --start-chapter 12
```

- Process a chapter range (inclusive):

```bash
npm run start -- --config ./config.json --start-chapter 5 --end-chapter 12
```

## Security
- Keep secrets safe:
  - `config.json` contains secrets (`notionApiKey`, `cookie`).
  - Never commit `config.json` to git.
