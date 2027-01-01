import { unstable_dev } from "wrangler";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
for (const file of ["integration", "browser"]) {
  const worker = await unstable_dev("src/index.ts", {
    config: "wrangler.jsonc",
    local: true,
    port: 0,
    persistTo: ".wrangler/suite-" + crypto.randomUUID(),
    logLevel: "error",
    experimental: { disableExperimentalWarning: true },
  });
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["tests/" + file + ".mjs", "http://127.0.0.1:" + worker.port],
      { timeout: 110000 },
    );
    console.log(stdout);
  } finally {
    await worker.stop();
  }
}
