import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeTempHub, guardHome } from "./temp-hub.ts";
import { generateFixtures } from "../../scripts/gen-fixtures.ts";
test("project tests run with an isolated home and no owner config", t => {
    const h = makeTempHub(t), outer = process.env.STARLOCK_TEST_OUTER_HOME;
    assert.ok(outer, "Run the suite with npm test to isolate its home");
    guardHome(homedir(), outer);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", "import {homedir} from 'node:os'; console.log(homedir())"], { env: h.env, encoding: "utf8" });
    assert.equal(child.status, 0);
    assert.equal(realpathSync(child.stdout.trim()), realpathSync(h.home));
});
test("the home guard rejects the real home", t => {
    const h = makeTempHub(t);
    assert.throws(() => guardHome(h.home, h.home), /real home/);
    guardHome(h.home, h.root);
});
test("seeded files reproduce the checked-in corpus byte for byte", t => {
    const h = makeTempHub(t), dir = h.file("fixtures");
    generateFixtures(dir);
    const shipped = fileURLToPath(new URL("../fixtures/shaping", import.meta.url));
    const files = readdirSync(shipped).sort();
    assert.deepEqual(readdirSync(dir).sort(), files);
    for (const f of files) {
        const bytes = readFileSync(join(dir, f));
        assert.deepEqual(bytes, readFileSync(join(shipped, f)), f);
        for (const match of bytes.toString().matchAll(/[\w.+-]+@([\w.-]+\.\w+)/g))
            assert.match(match[1]!, /^example\.(com|org)$/);
    }
    for (const kb of [20, 56])
        assert.equal(readFileSync(join(dir, "tracker-record-" + kb + "k.json")).length, kb * 1024);
});
