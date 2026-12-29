import {
    mkdtemp,
    mkdir,
    rename,
    rm,
    symlink,
    utimes,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    inspectCensorshipInput,
    readLocalCensorshipLyrics,
    sameCensorshipInput,
} from "../censorshipLocalInput";

let work: string;
let root: string;

beforeEach(async () => {
    work = await mkdtemp(join(tmpdir(), "ss-censorship-input-"));
    root = join(work, "library");
    await mkdir(join(root, "album"), { recursive: true });
    await writeFile(join(root, "album", "current.wav"), "local-fixture");
    await writeFile(join(work, "unrelated.wav"), "outside library");
});

afterEach(async () => {
    await rm(work, { recursive: true, force: true });
});

it("pins a library file independently of absolute or relative database paths", async () => {
    const first = await inspectCensorshipInput(root, "album/current.wav");
    const second = await inspectCensorshipInput(
        root,
        join(root, "album", "current.wav"),
    );
    expect(first).toMatchObject({
        relativePath: "album/current.wav",
        size: 13,
    });
    expect(sameCensorshipInput(first, second)).toBe(true);
});

it("fails closed for traversal, non-files and symlinks", async () => {
    await symlink(join(work, "unrelated.wav"), join(root, "link.wav"));
    await symlink(work, join(root, "linked"));
    for (const path of [
        "../unrelated.wav",
        "link.wav",
        "linked/unrelated.wav",
        "album",
        "album/../link.wav",
    ]) {
        await expect(inspectCensorshipInput(root, path)).rejects.toMatchObject({
            message: "UNSAFE_LOCAL_INPUT",
        });
    }
    await expect(
        inspectCensorshipInput(root, "missing.wav"),
    ).rejects.toMatchObject({ message: "LOCAL_INPUT_MISSING" });
});

it("detects replaced bytes even if an equal-sized file carries the same mtime", async () => {
    const path = join(root, "album", "current.wav");
    const fixed = new Date("2026-01-02T03:04:05.000Z");
    await utimes(path, fixed, fixed);
    const prior = await inspectCensorshipInput(root, path);
    const temp = join(root, "album", "replacement.wav");
    await writeFile(temp, "other-fixture");
    await utimes(temp, fixed, fixed);
    await rename(temp, path);
    const updated = await inspectCensorshipInput(root, path);
    expect(updated.size).toBe(prior.size);
    expect(updated.modifiedNs).toBe(prior.modifiedNs);
    expect(sameCensorshipInput(prior, updated)).toBe(false);
});

it("keeps optional lyric sidecars local and bounded", async () => {
    expect(
        await readLocalCensorshipLyrics(root, "album/current.wav"),
    ).toBeNull();
    await writeFile(
        join(root, "album", "current.lrc"),
        "[00:02.03]Учебный текст",
        "utf8",
    );
    expect(await readLocalCensorshipLyrics(root, "album/current.wav")).toBe(
        "[00:02.03]Учебный текст",
    );
    await writeFile(
        join(root, "album", "current.lrc"),
        Buffer.alloc(256 * 1024 + 1),
    );
    expect(
        await readLocalCensorshipLyrics(root, "album/current.wav"),
    ).toBeNull();
});
