#!/usr/bin/env node
import { existsSync } from "node:fs";
if(Number(process.versions.node.split(".")[0])<26){console.error("starlock requires Node.js 26 or newer");process.exitCode=4;}
else {
  const useSource = !existsSync(new URL("../dist/main.js", import.meta.url)) ||
    (process.env.STARLOCK_DEV === "1" && existsSync(new URL("../src/main.ts", import.meta.url)));
  const { runCli } = await import(useSource ? "../src/doors/cli/index.ts" : "../dist/doors/cli/index.js");
  process.exitCode = await runCli(process.argv.slice(2), async cfg => {
    const { startService } = await import(useSource ? "../src/main.ts" : "../dist/main.js");
    await startService(cfg);
  });
}
