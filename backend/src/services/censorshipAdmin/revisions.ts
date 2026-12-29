import type { CensorshipReference, CensorshipRun } from "@prisma/client";
import { z } from "zod";
import {
    inspectCensorshipInput,
    sameCensorshipInput,
} from "../censorshipLocalInput";
import { censorshipSourceSnapshotSchema } from "../censorshipRuns/types";
import type { VerifiedLocalSource } from "./contracts";
import { findLocalTrack, type CatalogTx, type LocalTrack } from "./model";
import { exactId } from "./schemas";

const revision = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const stamp = z.object({
    size: z.int().positive(),
    modifiedNs: z.string().regex(/^\d+$/),
    changedNs: z.string().regex(/^\d+$/),
    device: z.string().regex(/^\d+$/),
    inode: z.string().regex(/^\d+$/),
});
const observedInputs = z.object({ subject: stamp });
const libraryLocator = z.object({
    trackId: exactId,
    audioRevision: revision,
    observedInput: stamp,
});
const draftLocator = z.object({
    targetTrackId: exactId,
    draftId: z.uuidv4(),
    audioRevision: revision,
    observedInput: stamp,
});

/** A verified snapshot of both target and any persisted audio reference. */
export type ResultInputs = {
    subject: VerifiedLocalSource | null;
    references: Map<string, VerifiedLocalSource>;
    staleReasons: string[];
};

type BoundRun = Pick<
    CensorshipRun,
    | "trackId"
    | "audioRevision"
    | "referenceSetHash"
    | "sourceSnapshot"
    | "state"
    | "observedInputs"
>;

function isAudio(reference: CensorshipReference): boolean {
    return (
        reference.kind === "AUDIO_LIBRARY" || reference.kind === "AUDIO_DRAFT"
    );
}

/** Resolve the visible catalog entry to a checked physical source (never follow symlinks). */
export async function inspectLibraryAudio(
    musicPath: string,
    track: LocalTrack,
) {
    if (!track.filePath) return null;
    try {
        const file = await inspectCensorshipInput(musicPath, track.filePath);
        return file.relativePath.split("/").includes(".track-audio")
            ? null
            : file;
    } catch {
        return null;
    }
}

async function checkSubject(
    musicPath: string,
    track: LocalTrack,
    run: BoundRun,
): Promise<VerifiedLocalSource | null> {
    const snapshot = censorshipSourceSnapshotSchema.safeParse(
        run.sourceSnapshot,
    );
    const observed = observedInputs.safeParse(run.observedInputs);
    if (
        !snapshot.success ||
        !observed.success ||
        snapshot.data.subject.trackId !== track.id ||
        !run.audioRevision ||
        !revision.safeParse(run.audioRevision).success ||
        (snapshot.data.expectedAudioRevision &&
            snapshot.data.expectedAudioRevision !== run.audioRevision)
    )
        return null;
    if (
        track.audioHash &&
        track.audioHashedAt &&
        track.audioHashedAt >= track.fileModified &&
        track.audioHash !== run.audioRevision
    )
        return null;
    const current = await inspectLibraryAudio(musicPath, track);
    if (!current || !sameCensorshipInput(current, observed.data.subject))
        return null;
    return {
        root: "library",
        relativePath: current.relativePath,
        audioRevision: run.audioRevision,
        observedInput: observed.data.subject,
    };
}

async function checkReference(
    db: CatalogTx,
    musicPath: string,
    trackId: string,
    reference: CensorshipReference,
): Promise<VerifiedLocalSource | null> {
    const parsed =
        reference.kind === "AUDIO_LIBRARY"
            ? libraryLocator.safeParse(reference.locator)
            : draftLocator.safeParse(reference.locator);
    if (!parsed.success) return null;
    const locator = parsed.data;
    if (
        reference.contentHash &&
        reference.contentHash !== locator.audioRevision
    )
        return null;
    if ("trackId" in locator) {
        if (locator.trackId === trackId) return null;
        const track = await findLocalTrack(db, locator.trackId);
        const current = track && (await inspectLibraryAudio(musicPath, track));
        if (!current || !sameCensorshipInput(current, locator.observedInput))
            return null;
        return {
            root: "library",
            relativePath: current.relativePath,
            audioRevision: locator.audioRevision,
            observedInput: locator.observedInput,
        };
    }
    if (locator.targetTrackId !== trackId) return null;
    const row = await db.trackAudioVersion.findUnique({
        where: { source_trackId: { source: "library", trackId } },
        select: { source: true, trackId: true, draftId: true },
    });
    if (
        row?.source !== "library" ||
        row.trackId !== trackId ||
        row.draftId !== locator.draftId
    )
        return null;
    try {
        const relativePath = `${locator.draftId}.mp3`;
        // Anchor under the library root so a replaced .track-audio directory cannot act as a symlink root.
        const current = await inspectCensorshipInput(
            musicPath,
            `.track-audio/${relativePath}`,
        );
        if (!sameCensorshipInput(current, locator.observedInput)) return null;
        return {
            root: "track_audio",
            relativePath,
            audioRevision: locator.audioRevision,
            observedInput: locator.observedInput,
        };
    } catch {
        return null;
    }
}

/** Compare every audio locator in a result with its exact current local input. */
export async function verifyResultInputs(
    db: CatalogTx,
    musicPath: string,
    track: LocalTrack,
    run: BoundRun,
    references: readonly CensorshipReference[],
): Promise<ResultInputs> {
    const output: ResultInputs = {
        subject: null,
        references: new Map(),
        staleReasons: [],
    };
    if (run.state !== "COMPLETED") return output;
    output.subject = await checkSubject(musicPath, track, run);
    if (!output.subject) output.staleReasons.push("AUDIO_REVISION_CHANGED");
    if (!run.referenceSetHash)
        output.staleReasons.push("REFERENCE_SET_UNAVAILABLE");
    for (const reference of references.filter(isAudio)) {
        const source = await checkReference(db, musicPath, track.id, reference);
        if (source) output.references.set(reference.id, source);
        else if (!output.staleReasons.includes("REFERENCE_INPUT_CHANGED"))
            output.staleReasons.push("REFERENCE_INPUT_CHANGED");
    }
    return output;
}
