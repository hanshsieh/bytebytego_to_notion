import assert from "node:assert/strict";
import { describe, it, afterEach } from "node:test";
import sinon from "sinon";
import { ArgParser } from "../src/cli/ArgParser.js";

describe("ArgParser", () => {
  afterEach(() => {
    sinon.restore();
  });

  it("parses config, dry-run, and chapter range", () => {
    const parser = new ArgParser();
    const args = parser.parse([
      "--config",
      "./custom.json",
      "--dry-run",
      "--start-chapter",
      "2",
      "--end-chapter",
      "6",
    ]);

    assert.deepEqual(args, {
      configPath: "./custom.json",
      dryRun: true,
      startChapter: 2,
      endChapter: 6,
    });
  });

  it("throws when end chapter is less than start chapter", () => {
    const parser = new ArgParser();
    assert.throws(
      () => parser.parse(["--start-chapter", "10", "--end-chapter", "2"]),
      /--end-chapter must be greater than or equal to --start-chapter/,
    );
  });

  it("prints help and exits with code 0", () => {
    const parser = new ArgParser();
    const logStub = sinon.stub(console, "log");
    const exitStub = sinon.stub(process, "exit").throws(new Error("EXIT"));

    assert.throws(() => parser.parse(["--help"]), /EXIT/);
    assert.equal(logStub.calledOnce, true);
    assert.equal(exitStub.calledOnceWithExactly(0), true);
  });
});

