import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import sinon from "sinon";
import { ByteByteGoImporter } from "../src/core/ByteByteGoImporter.js";
import { CancellationController } from "../src/core/CancellationController.js";

describe("ByteByteGoImporter schema validation", () => {
  afterEach(() => {
    sinon.restore();
  });

  it("fails fast in dry-run when title property rename would be required", async () => {
    const importer = new ByteByteGoImporter(new CancellationController()) as any;
    const notion = {
      databases: {
        retrieve: sinon.stub().resolves({
          object: "database",
          properties: {
            Name: { type: "title" },
            Chapter: { type: "number" },
          },
        }),
        update: sinon.stub().resolves({}),
      },
      dataSources: {
        update: sinon.stub().resolves({}),
      },
    };

    await assert.rejects(
      () => importer.ensureDatabaseSchema(notion, "db_1", true),
      /Dry-run mode does not write schema changes/,
    );
    assert.equal(notion.databases.update.called, false);
    assert.equal(notion.dataSources.update.called, false);
  });

  it("fails fast in dry-run when Chapter property is missing", async () => {
    const importer = new ByteByteGoImporter(new CancellationController()) as any;
    const notion = {
      databases: {
        retrieve: sinon.stub().resolves({
          object: "database",
          properties: {
            Title: { type: "title" },
          },
        }),
        update: sinon.stub().resolves({}),
      },
      dataSources: {
        update: sinon.stub().resolves({}),
      },
    };

    await assert.rejects(
      () => importer.ensureDatabaseSchema(notion, "db_1", true),
      /missing `Chapter` \(number\)/,
    );
    assert.equal(notion.databases.update.called, false);
    assert.equal(notion.dataSources.update.called, false);
  });

  it("keeps existing behavior by creating Chapter when not in dry-run", async () => {
    const importer = new ByteByteGoImporter(new CancellationController()) as any;
    const notion = {
      databases: {
        retrieve: sinon.stub().resolves({
          object: "database",
          properties: {
            Title: { type: "title" },
          },
        }),
        update: sinon.stub().resolves({}),
      },
      dataSources: {
        update: sinon.stub().resolves({}),
      },
    };

    const target = await importer.ensureDatabaseSchema(notion, "db_1", false);

    assert.equal(notion.databases.update.calledOnce, true);
    assert.deepEqual(target, {
      databaseId: "db_1",
      dataSourceId: null,
      hasChapterGroupProperty: false,
    });
  });
});
