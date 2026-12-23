import { spawn } from "node:child_process";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { callsState, journal, readScenario, serveFixture, startup } from "./scenario.ts";
await startup();
const g = readScenario().grandchild;
if (g) {
    const child = spawn(process.execPath, ["-e",
        (g.ignore_sigterm ? "process.on('SIGTERM',()=>{});" : "") +
            "process.stdout.write('ready\\n');setInterval(()=>{},60000)"], { stdio: ["ignore", "pipe", "ignore"], detached: g.detached ?? false, windowsHide: true });
    await new Promise<void>((resolve, reject) => { child.once("error", reject); child.stdout.once("data", () => resolve()); });
    journal({ event: "grandchild", pid: child.pid });
}
await serveFixture(new StdioServerTransport(), callsState(), () => process.exit(1));
process.stdin.on("end", () => process.exit(0));
