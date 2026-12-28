import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// Executed in a disposable, freshly installed npm consumer.
const reserve = createServer();
reserve.listen(0, "127.0.0.1"); await once(reserve, "listening");
const port = reserve.address().port;
await new Promise(r => reserve.close(r));
const pkg = resolve("node_modules/starlock");
writeFileSync("backend.mjs", `import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const worker = spawn(process.execPath,['-e','setInterval(()=>{},60000)'],{detached:process.platform==='win32',stdio:'ignore',windowsHide:true});
writeFileSync('backend.pids', JSON.stringify([process.pid,worker.pid]));
await import('./node_modules/starlock/examples/weather.mjs');`);
writeFileSync("config.json", JSON.stringify({ hub:{server:{port}, data_dir:resolve("data")}, servers:{
    demo:{command:process.execPath,args:[resolve("backend.mjs")],labels:{read:["get_weather"]}}
}}));
const child = spawn(process.execPath, [resolve(pkg,"bin/starlock.js"),"serve","config.json"], {stdio:"inherit",windowsHide:true});
const exit = once(child,"exit");
const url = new URL("http://127.0.0.1:"+port+"/mcp");
const client = new Client({name:"clean-install-consumer",version:"1"});
async function until(f) {
    const end = Date.now()+20000;
    while (!await f()) { if (Date.now() >= end) throw Error("Package smoke deadline exceeded"); await delay(50); }
}
try {
    await until(async () => {
        assert.equal(child.exitCode,null,"packaged service exited early");
        return fetch(new URL("/health",url)).then(r=>r.ok,()=>false);
    });
    const tr = new StreamableHTTPClientTransport(url);
    await client.connect(tr);
    assert.equal((await client.listTools()).tools.length,8);
    const op = async (name,args={}) => (await client.callTool({name,arguments:args})).structuredContent;
    await until(async () => (await op("hub_status")).data.servers[0].state === "ready");
    const live = await op("call_tool",{name:"demo__get_weather",arguments:{city:"Lisbon",country:"PT"},scope:"consumer"});
    assert.equal(live.ok,true,JSON.stringify(live)); assert.equal(typeof live.data.humidity,"number");
    const saved = await op("hub_fetch",{entry_id:live.entry_id,view:"original"});
    assert.deepEqual(saved.data.structuredContent,live.data);
    console.log("Installed SDK client → installed hub → stdio weather: eight tools, call and original fetch OK. Protocol:",tr.protocolVersion);
} finally {
    await client.close();
    if (child.exitCode===null && child.signalCode===null) child.kill();
    await exit;
}
for (const pid of JSON.parse(readFileSync("backend.pids","utf8")))
    await until(()=>{try {process.kill(pid,0);return false;} catch(e){if(e.code!=="ESRCH")throw e;return true;}});
console.log("Service exit reaped the backend and its worker.");
