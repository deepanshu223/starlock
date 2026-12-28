import { mkdtempSync, realpathSync, rmSync, mkdirSync, readdirSync, existsSync, copyFileSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, relative, isAbsolute, sep } from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
// Use the npm that launched this script; native arguments work the same on Windows and POSIX.
const npm = process.env.npm_execpath;
if (!npm)
    throw new Error("Run npm run test:package");
const base = realpathSync(tmpdir());
const work = mkdtempSync(join(base, "starlock-package-"));
try {
    const runNpm = (args: string[]) => execFileSync(process.execPath, [npm, ...args], { stdio: "inherit", windowsHide: true });
    runNpm(["pack", "--offline", "--pack-destination", work, "--silent"]);
    const [tar] = readdirSync(work).filter(f => f.endsWith(".tgz"));
    assert.ok(tar, "npm did not produce a tarball");
    const consumer = join(work, "consumer");
    mkdirSync(consumer);
    // A fresh npm ci caches locked tarballs, but not necessarily the registry
    // metadata needed to resolve a new consumer's dependency ranges.
    runNpm(["install", "--prefer-offline", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", consumer, join(work, tar)]);
    const pkg = join(consumer, "node_modules", "starlock");
    assert.equal(existsSync(join(pkg, "src")), false);
    // The package ships the user guides, and nothing else, under docs/.
    const guides = readdirSync(join(pkg, "docs")).sort();
    assert.ok(guides.length >= 2 && guides.every(name => name.endsWith(".md")), "docs/ holds only Markdown guides: " + guides.join(", "));
    assert.equal(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).license, "MIT");
    assert.match(readFileSync(join(pkg, "LICENSE"), "utf8"), /^MIT License/);
    // Every relative link in a shipped page must resolve inside the package.
    for (const file of ["README.md", "SECURITY.md", "CHANGELOG.md", "CONTRIBUTING.md", ...guides.map(name => join("docs", name))]) {
        const markdown = readFileSync(join(pkg, file), "utf8");
        for (const [, href] of markdown.matchAll(/\[[^\]\n]*\]\(([^\s)]+)\)/g)) {
            if (!href || /^(?:[a-z][a-z\d+.-]*:|#)/i.test(href)) continue;
            const target = resolve(pkg, dirname(file), decodeURIComponent(href.split("#")[0]!));
            const path = relative(pkg, target);
            assert.ok(path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path), file + " links outside the package: " + href);
            assert.ok(statSync(target, {throwIfNoEntry:false})?.isFile(), file + " links to a missing package file: " + href);
        }
    }
    const help = process.platform === "win32"
        ? execFileSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "node_modules\\.bin\\starlock.cmd --help"], {cwd:consumer, encoding:"utf8", windowsHide:true})
        : execFileSync(join(consumer, "node_modules", ".bin", "starlock"), ["--help"], {encoding:"utf8"});
    assert.match(help, /Usage: starlock/);
    // Run the consumer in its own module tree, resolving only installed packages.
    copyFileSync(new URL("./package-client.mjs", import.meta.url), join(consumer, "client.mjs"));
    execFileSync(process.execPath, ["client.mjs"], { cwd: consumer, stdio: "inherit", windowsHide: true });
}
finally {
    const target = realpathSync(work);
    if (dirname(target) !== base)
        throw new Error("Unexpected temporary package directory");
    rmSync(target, { recursive: true, force: true });
}
