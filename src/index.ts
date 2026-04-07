import { ArgParser } from "./cli/ArgParser.js";
import { AppConfigLoader } from "./config/AppConfigLoader.js";
import { ByteByteGoImporter } from "./core/ByteByteGoImporter.js";
import { CancellationController } from "./core/CancellationController.js";

async function main(): Promise<void> {
  const parser = new ArgParser();
  const configLoader = new AppConfigLoader();
  const cancellation = new CancellationController();
  const importer = new ByteByteGoImporter(cancellation);
  const args = parser.parse(process.argv.slice(2));
  const config = await configLoader.load(args.configPath);

  // Keep SIGINT + process.exit handling in entry point.
  process.on("SIGINT", () => {
    if (!cancellation.isCancelled()) {
      cancellation.cancel();
      process.stdout.write("\n");
      console.log("Cancellation requested. Waiting for in-progress operations to settle...");
      console.log("Press Ctrl+C again to force exit.");
    } else {
      process.exit(1);
    }
  });

  await importer.run(config, args);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Execution failed: ${message}`);
  process.exitCode = 1;
});
