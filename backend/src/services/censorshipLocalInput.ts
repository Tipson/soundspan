import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";

const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_LYRICS_BYTES = 256 * 1024;
const DIRECTORY =
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Local availability failure safe to forward as a stable reason code. */
export class CensorshipLocalInputError extends Error {
    constructor(
        readonly code:
            | "LOCAL_INPUT_MISSING"
            | "UNSAFE_LOCAL_INPUT"
            | "INPUT_CHANGED",
    ) {
        super(code);
    }
}

/** Physical file identity captured from the open inode, not from caller headers. */
export interface CensorshipInputStamp {
    size: number;
    modifiedNs: string;
    changedNs: string;
    device: string;
    inode: string;
}

/** Binds an internal relative locator to a physical observation of the file. */
export interface CensorshipInputObservation extends CensorshipInputStamp {
    relativePath: string;
}

function normalizedName(root: string, catalogPath: string): string {
    if (
        !catalogPath ||
        catalogPath.length > 4096 ||
        /[\0\\]/.test(catalogPath) ||
        catalogPath.split(sep).includes("..")
    ) {
        throw new CensorshipLocalInputError("UNSAFE_LOCAL_INPUT");
    }
    const name = relative(root, resolve(root, catalogPath));
    if (
        !name ||
        name === ".." ||
        name.startsWith(`..${sep}`) ||
        isAbsolute(name)
    ) {
        throw new CensorshipLocalInputError("UNSAFE_LOCAL_INPUT");
    }
    return name;
}

async function statFile(
    file: FileHandle,
    limit: number,
): Promise<CensorshipInputStamp> {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.size < 1n || stat.size > BigInt(limit))
        throw new CensorshipLocalInputError("UNSAFE_LOCAL_INPUT");
    return {
        size: Number(stat.size),
        modifiedNs: String(stat.mtimeNs),
        changedNs: String(stat.ctimeNs),
        device: String(stat.dev),
        inode: String(stat.ino),
    };
}

async function withPinnedFile<T>(
    rootPath: string,
    catalogPath: string,
    fn: (file: FileHandle, name: string) => Promise<T>,
): Promise<T> {
    const root = resolve(rootPath);
    const name = normalizedName(root, catalogPath);
    try {
        const canonical = await realpath(root);
        const components = name.split(sep);
        const leaf = components.pop()!;
        let directory = await open(canonical, DIRECTORY);
        try {
            // Linux container paths below the configured root are opened one
            // descriptor at a time; even a concurrent symlink swap cannot escape.
            for (const component of components) {
                const next = await open(
                    `/proc/self/fd/${directory.fd}/${component}`,
                    DIRECTORY,
                );
                const previous = directory;
                directory = next;
                await previous.close();
            }
            const file = await open(
                `/proc/self/fd/${directory.fd}/${leaf}`,
                FILE,
            );
            try {
                if (
                    (await realpath(`/proc/self/fd/${file.fd}`)) !==
                    join(canonical, name)
                ) {
                    throw new CensorshipLocalInputError("UNSAFE_LOCAL_INPUT");
                }
                return await fn(file, name);
            } finally {
                await file.close();
            }
        } finally {
            await directory.close();
        }
    } catch (error) {
        if (error instanceof CensorshipLocalInputError) throw error;
        throw new CensorshipLocalInputError(
            (error as NodeJS.ErrnoException).code === "ENOENT"
                ? "LOCAL_INPUT_MISSING"
                : "UNSAFE_LOCAL_INPUT",
        );
    }
}

/** Validate relative or absolute server-owned paths, without reading the whole file in the API. */
export function inspectCensorshipInput(
    root: string,
    catalogPath: string,
): Promise<CensorshipInputObservation> {
    return withPinnedFile(root, catalogPath, async (file, name) => ({
        relativePath: name.split(sep).join("/"),
        ...(await statFile(file, MAX_FILE_BYTES)),
    }));
}

/** A same-size replacement or restored mtime still changes ctime or inode. */
export function sameCensorshipInput(
    a: CensorshipInputStamp,
    b: CensorshipInputStamp,
): boolean {
    return (
        a.size === b.size &&
        a.modifiedNs === b.modifiedNs &&
        a.changedNs === b.changedNs &&
        a.device === b.device &&
        a.inode === b.inode
    );
}

/** Optional existing LRC beside the server-owned audio file; never resolves a network source. */
export async function readLocalCensorshipLyrics(
    root: string,
    catalogPath: string,
): Promise<string | null> {
    if (!extname(catalogPath)) return null;
    const lrcPath = `${catalogPath.slice(0, -extname(catalogPath).length)}.lrc`;
    try {
        return await withPinnedFile(root, lrcPath, async (file) => {
            const before = await statFile(file, MAX_LYRICS_BYTES);
            const bytes = Buffer.alloc(before.size + 1);
            let offset = 0;
            while (offset < bytes.length) {
                const part = await file.read(
                    bytes,
                    offset,
                    bytes.length - offset,
                    offset,
                );
                if (!part.bytesRead) break;
                offset += part.bytesRead;
            }
            if (
                offset !== before.size ||
                !sameCensorshipInput(
                    before,
                    await statFile(file, MAX_LYRICS_BYTES),
                )
            )
                return null;
            return (
                new TextDecoder("utf-8", { fatal: true })
                    .decode(bytes.subarray(0, offset))
                    .trim() || null
            );
        });
    } catch {
        return null;
    }
}
