import { lstatSync, realpathSync, mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync, linkSync, copyFileSync, constants } from "node:fs";
import { relative, dirname, isAbsolute, resolve, join, basename, sep } from "node:path";
import { HubError } from "../contracts/index.ts";
import { expandPath, type Config } from "../config/index.ts";
/** Where a call's result goes, and whether the file holds the complete SDK result instead of the payload. */
export type Output = { path: string; original: boolean };
export type OutputFile = { path: string; bytes: number; items: number | null };
const inside = (root: string, path: string) => { const r = relative(root, path); return r === "" || (r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r)); };
function existing(path: string) { try {
    return lstatSync(path);
}
catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT")
        throw e;
} }
// The real path, with every link and Windows short name resolved; missing trailing parts are appended as given.
function real(path: string) {
    let ancestor = path;
    while (!existing(ancestor) && ancestor !== dirname(ancestor))
        ancestor = dirname(ancestor);
    return resolve(realpathSync.native(ancestor), relative(ancestor, path));
}
function target(path: string, c: Config) {
    if (!path || /[\\/]$/.test(path) || path.split(/[\\/]/).includes(".."))
        throw new HubError("bad_request", "Choose a file under an allowed output directory");
    const abs = expandPath(path, c.hub.output.dir), stat = existing(abs);
    if (stat && !stat.isFile())
        throw new HubError("bad_request", "Output target is not a regular file");
    const actual = real(abs), out = real(c.hub.output.dir);
    const roots = c.hub.output.allowed_roots.filter(r => existing(r)).map(real);
    if (!roots.some(r => inside(r, actual)))
        throw new HubError("bad_request", "Output file is outside the allowed roots", { hint: "Allowed: " + roots.join(", ") + ". A relative path lands in " + out });
    if (inside(real(c.hub.data_dir), actual) && !inside(out, actual) ||
        inside(real(c.file), actual) || inside(real(join(dirname(c.file), ".env")), actual))
        throw new HubError("bad_request", "Choose an output file outside the hub's internal files");
    // The hub owns its output folder. Anywhere else, an existing file is never replaced.
    if (stat && !inside(out, actual))
        throw new HubError("bad_request", "Output file already exists outside the output folder; it is never replaced", { hint: "Choose a new file name, or a path under " + out });
    return actual;
}
export const outputPath = target;
// Moves a finished temporary file into place. Only inside the output folder may it replace a file. Elsewhere it uses
// a hard link, which fails if the name exists, falling back to an exclusive copy where links are unsupported.
export function commitFile(tmp: string, path: string, replace: boolean) {
    if (replace)
        return renameSync(tmp, path);
    try {
        try {
            linkSync(tmp, path);
        }
        catch (e) {
            if ((e as NodeJS.ErrnoException).code === "EEXIST")
                throw e;
            copyFileSync(tmp, path, constants.COPYFILE_EXCL);
        }
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST")
            throw new HubError("bad_request", "Output file already exists outside the output folder; it is never replaced");
        throw e;
    }
    unlinkSync(tmp);
}
export function writeOutput(path: string, data: string, id: string, c: Config) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    path = target(path, c);
    const tmp = join(dirname(path), "." + basename(path) + "." + id + ".tmp"), fd = openSync(tmp, "wx", 0o600);
    try {
        try {
            writeFileSync(fd, data);
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        }
        commitFile(tmp, path, inside(real(c.hub.output.dir), path));
    }
    catch (e) {
        try {
            unlinkSync(tmp);
        }
        catch { }
        throw e;
    }
    return Buffer.byteLength(data);
}
/** Writes a stored result to its destination, which is checked again now, and describes the file as every reply does. */
export function saveOutput(path: string, data: string, items: number | undefined, id: string, entry: number, c: Config): OutputFile {
    try {
        return { path, bytes: writeOutput(path, data, id, c), items: items ?? null };
    }
    catch {
        throw new HubError("hub_error", "Could not write output file; response stored as entry " + entry);
    }
}
