import type { Prisma } from "@prisma/client";
import { config } from "../config";
import { prisma } from "../utils/db";
import { getCensorshipLyricsCandidates } from "../services/lyrics";
import { analyzeCensorshipText } from "../services/censorshipEvidence/textEvidence";
import {
    findCensorshipReferences,
    type CensorshipApprovedReference,
    type CensorshipLibraryRecording,
} from "../services/censorshipEvidence/references";
import {
    CensorshipAnalyzerClient,
    CensorshipAnalyzerError,
    type AnalyzerJobInput,
    type AnalyzerLocator,
    type AnalyzerStage,
} from "../services/censorshipAnalyzerClient";
import {
    inspectCensorshipInput,
    readLocalCensorshipLyrics,
    sameCensorshipInput,
    type CensorshipInputObservation,
    type CensorshipInputStamp,
} from "../services/censorshipLocalInput";
import {
    CensorshipStageError,
    runCensorshipAnalyzerStage,
} from "../services/censorshipOperations";
import { foldCensorshipRunResult } from "../services/censorshipRunResult";
import {
    advanceCensorshipRunStage,
    type CensorshipLease,
    type ClaimedCensorshipRun,
    type CensorshipFinishResult,
} from "../services/censorshipRuns";
import {
    eligibleTrackSelect,
    eligibleTrackWhere,
    type EligibleTrack,
} from "../services/censorshipRuns/store";
import { audioVersionIdSchema } from "../services/trackAudioVersions";

const searchTake = 24;
const embeddedLimit = 256 * 1024;
const optionalAsrErrors = new Set([
    "ASR_TIMEOUT",
    "MODEL_ERROR",
    "COMPUTE_ERROR",
]);
type PipelineStage = "QUICK" | "ASR" | "COMPARE" | "FINALIZE";
type RawSource = {
    root: AnalyzerLocator["root"];
    catalogPath: string;
    expectedRevision: string | null;
};
type Source = {
    input: RawSource;
    observation: CensorshipInputObservation;
    locator: AnalyzerLocator;
    durationMs: number;
};

function exactStamp(source: Source): CensorshipInputStamp {
    const { size, modifiedNs, changedNs, device, inode } = source.observation;
    return { size, modifiedNs, changedNs, device, inode };
}

function readTrack(id: string) {
    return prisma.track.findFirst({
        where: { ...eligibleTrackWhere, id },
        select: eligibleTrackSelect,
    });
}

function asRecording(
    track: EligibleTrack,
    audioRevision = track.audioHash,
): CensorshipLibraryRecording {
    return {
        id: track.id,
        title: track.displayTitle ?? track.title,
        edition: track.album.title,
        artists: [track.album.artist.name],
        durationSeconds: track.duration,
        isrc: track.isrc,
        recordingMbid: track.recordingMbid,
        audioRevision,
    };
}

async function lookupLocalCandidates(
    target: EligibleTrack,
): Promise<EligibleTrack[]> {
    const identities: Prisma.TrackWhereInput[] = [];
    if (target.recordingMbid)
        identities.push({ recordingMbid: target.recordingMbid });
    if (target.isrc) identities.push({ isrc: target.isrc });
    identities.push({
        OR: [
            { title: { equals: target.title, mode: "insensitive" } },
            {
                displayTitle: {
                    equals: target.displayTitle ?? target.title,
                    mode: "insensitive",
                },
            },
        ],
        album: {
            artist: {
                name: { equals: target.album.artist.name, mode: "insensitive" },
            },
        },
    });
    return prisma.track.findMany({
        where: {
            ...eligibleTrackWhere,
            id: { not: target.id },
            OR: identities,
            ...(target.duration > 0
                ? {
                      duration: {
                          gte: Math.max(1, target.duration - 12),
                          lte: target.duration + 12,
                      },
                  }
                : {}),
        },
        orderBy: { id: "asc" },
        take: searchTake,
        select: eligibleTrackSelect,
    });
}

async function explicitSource(
    owner: string,
    selection: CensorshipApprovedReference,
    expectedAudioRevision: string | null,
): Promise<RawSource | null> {
    if (selection.kind === "library") {
        const row = await readTrack(selection.trackId);
        return row?.filePath
            ? {
                  root: "library",
                  catalogPath: row.filePath,
                  expectedRevision: expectedAudioRevision,
              }
            : null;
    }
    if (!audioVersionIdSchema.safeParse(selection.versionId).success)
        return null;
    const row = await prisma.trackAudioVersion.findUnique({
        where: { source_trackId: { source: "library", trackId: owner } },
        select: { draftId: true },
    });
    return row?.draftId === selection.versionId
        ? {
              root: "track_audio",
              catalogPath: `.track-audio/${selection.versionId}.mp3`,
              expectedRevision: null,
          }
        : null;
}

function inspect(input: RawSource) {
    return inspectCensorshipInput(config.music.musicPath, input.catalogPath);
}

function stillMatchesScanner(
    observation: CensorshipInputObservation,
    subject: ClaimedCensorshipRun["sourceSnapshot"]["subject"],
): boolean {
    return (
        (subject.fileSize === null || subject.fileSize === observation.size) &&
        (subject.fileModified === null ||
            new Date(subject.fileModified).getTime() ===
                Number(BigInt(observation.modifiedNs) / 1_000_000n))
    );
}

async function readAuthorizedText(trackId: string, source: Source) {
    const [lrc, embedded] = await Promise.all([
        readLocalCensorshipLyrics(
            config.music.musicPath,
            source.input.catalogPath,
        ),
        prisma.trackLyrics.findUnique({
            where: { trackId },
            select: {
                source: true,
                plainLyrics: true,
                syncedLyrics: true,
                updatedAt: true,
            },
        }),
    ]);
    const references = [];
    if (lrc)
        references.push({
            id: `library-lrc:${trackId}`,
            kind: "provided" as const,
            syncedLyrics: lrc,
            familyId: `library:${trackId}`,
        });
    if (
        embedded?.source === "embedded" &&
        embedded.updatedAt.getTime() >=
            Number(BigInt(source.observation.modifiedNs) / 1_000_000n) &&
        Buffer.byteLength(embedded.plainLyrics ?? "") +
            Buffer.byteLength(embedded.syncedLyrics ?? "") <=
            embeddedLimit
    ) {
        references.push({
            id: `embedded:${trackId}`,
            kind: "embedded" as const,
            plainLyrics: embedded.plainLyrics,
            syncedLyrics: embedded.syncedLyrics,
            familyId: `library:${trackId}`,
        });
    }
    return references;
}

/** One complete run uses a live SQL lease, pinned local streams, and an isolated analyzer. */
export async function computeCensorshipRun(
    run: ClaimedCensorshipRun,
    lease: CensorshipLease,
    client: CensorshipAnalyzerClient,
    signal: AbortSignal,
): Promise<CensorshipFinishResult> {
    const snapshot = run.sourceSnapshot;
    const pins = snapshot.comparePins;
    if (snapshot.reference && !pins)
        throw new CensorshipStageError("INPUT_CHANGED");
    const current = await readTrack(run.trackId);
    if (!current?.filePath)
        throw new CensorshipStageError(
            pins ? "INPUT_CHANGED" : "LOCAL_INPUT_MISSING",
        );
    const reasonCodes: string[] = [];
    // A redelivery starts a fresh compute lease; only advance the visible
    // stage monotonically when recovering an already-running stage.
    const stageOrder: PipelineStage[] = ["QUICK", "ASR", "COMPARE", "FINALIZE"];
    let activeStage = run.stage;
    async function advance(stage: PipelineStage) {
        const from =
            activeStage === "PREPARE" ? -1 : stageOrder.indexOf(activeStage);
        if (stageOrder.indexOf(stage) > from) {
            if (!(await advanceCensorshipRunStage(lease, stage)))
                throw new CensorshipStageError("LEASE_LOST");
            activeStage = stage;
        }
        signal.throwIfAborted();
    }
    function execute<S extends AnalyzerStage>(
        stage: S,
        subject: AnalyzerLocator,
        references: AnalyzerLocator[] = [],
        suffix = "",
    ) {
        const job: AnalyzerJobInput & { stage: S } = {
            runId: run.id,
            leaseToken: suffix
                ? `${lease.leaseToken}-${suffix}`
                : lease.leaseToken,
            stage,
            algorithmVersion: run.rulesVersion,
            subject,
            references,
            settings: {},
        };
        return runCensorshipAnalyzerStage(client, job, { signal });
    }
    async function checkInput(input: RawSource, pin?: CensorshipInputStamp) {
        try {
            const observation = await inspect(input);
            if (!pin || sameCensorshipInput(pin, observation))
                return observation;
        } catch (error) {
            if (!pin) throw error;
        }
        throw new CensorshipStageError("INPUT_CHANGED");
    }
    async function prepare(
        input: RawSource,
        suffix = "",
        pin?: CensorshipInputStamp,
    ): Promise<Source> {
        const observation = await checkInput(input, pin);
        const locator: AnalyzerLocator = {
            root: input.root,
            relativePath:
                input.root === "track_audio"
                    ? observation.relativePath.slice(".track-audio/".length)
                    : observation.relativePath,
            audioRevision: input.expectedRevision,
        };
        const measured = await execute("prepare", locator, [], suffix);
        if (
            input.expectedRevision &&
            input.expectedRevision !== measured.audioRevision
        )
            throw new CensorshipStageError("INPUT_CHANGED");
        await checkInput(input, observation);
        return {
            input,
            observation,
            locator: { ...locator, audioRevision: measured.audioRevision },
            durationMs: measured.durationMs,
        };
    }

    const subject = await prepare(
        {
            root: "library",
            catalogPath: current.filePath,
            expectedRevision: snapshot.expectedAudioRevision,
        },
        "",
        pins?.subject,
    );
    if (!stillMatchesScanner(subject.observation, snapshot.subject))
        throw new CensorshipStageError("INPUT_CHANGED");
    await advance("QUICK");
    const quick = await execute("quick", subject.locator);
    await advance("ASR");
    let asr;
    try {
        asr = await execute("asr", subject.locator);
        if (asr.reasonCode) reasonCodes.push(asr.reasonCode);
    } catch (error) {
        // After the configured retry series, keep measured DSP rather than
        // presenting an unavailable optional model as a negative signal.
        if (run.attempts < 4 || signal.aborted) throw error;
        if (
            error instanceof CensorshipAnalyzerError &&
            error.code === "ANALYZER_UNAVAILABLE"
        ) {
            reasonCodes.push("ASR_ANALYZER_UNAVAILABLE");
        } else if (
            error instanceof CensorshipStageError &&
            optionalAsrErrors.has(error.code)
        ) {
            reasonCodes.push(error.code);
        } else {
            throw error;
        }
    }
    await advance("COMPARE");
    const approved: CensorshipApprovedReference[] = snapshot.reference
        ? [snapshot.reference]
        : [];
    const discovered = approved.length
        ? []
        : await lookupLocalCandidates(current);
    const target = asRecording(current, subject.locator.audioRevision);
    const discovery = await findCensorshipReferences(target, [], {
        discoverLibrary: async () =>
            discovered.map((candidate) => asRecording(candidate)),
        readApproved: async () => null,
    });
    // Catalog identifiers rank candidates but do not authorize a second input.
    if (!approved.length && discovery.candidates.length)
        reasonCodes.push("LOCAL_REFERENCE_METADATA_ONLY");
    const references: NonNullable<
        CensorshipFinishResult["references"]
    >[number][] = [];
    const sources: Source[] = [];
    const used = new Set([subject.locator.audioRevision]);
    for (const [index, reference] of approved.entries()) {
        if (reference.kind === "library" && reference.trackId === run.trackId)
            continue;
        const expected =
            snapshot.reference?.kind === "library" &&
            reference.kind === "library" &&
            reference.trackId === snapshot.reference.trackId
                ? snapshot.reference.subject.audioRevision
                : null;
        const input = await explicitSource(run.trackId, reference, expected);
        if (!input) {
            if (pins) throw new CensorshipStageError("INPUT_CHANGED");
            reasonCodes.push("REFERENCE_INPUT_MISSING");
            continue;
        }
        try {
            const source = await prepare(
                input,
                `ref-${index}`,
                pins?.reference,
            );
            const audioRevision = source.locator.audioRevision!;
            if (used.has(audioRevision)) {
                reasonCodes.push("DUPLICATE_REFERENCE_AUDIO");
                continue;
            }
            used.add(audioRevision);
            sources.push(source);
            references.push({
                kind:
                    reference.kind === "library"
                        ? "AUDIO_LIBRARY"
                        : "AUDIO_DRAFT",
                sourceId:
                    reference.kind === "library"
                        ? reference.trackId
                        : reference.versionId,
                locator: {
                    ...(reference.kind === "library"
                        ? { trackId: reference.trackId }
                        : {
                              targetTrackId: run.trackId,
                              draftId: reference.versionId,
                          }),
                    audioRevision,
                    observedInput: { ...exactStamp(source) },
                    durationMs: source.durationMs,
                },
                contentHash: audioRevision,
                quality: "metadata_only",
                provenance: {
                    identitySource: snapshot.reference
                        ? "admin_selected"
                        : "catalog",
                },
            });
        } catch (error) {
            if (
                error instanceof CensorshipAnalyzerError ||
                (error instanceof CensorshipStageError &&
                    ["INPUT_CHANGED", "STALE_INPUT"].includes(error.code)) ||
                signal.aborted
            )
                throw error;
            reasonCodes.push("REFERENCE_INPUT_UNUSABLE");
        }
    }
    const compared = sources.length
        ? await execute(
              "compare",
              subject.locator,
              sources.map(({ locator }) => locator),
          )
        : null;
    const authorized = await readAuthorizedText(run.trackId, subject);
    for (const [index, reference] of references.entries()) {
        if (reference.kind === "AUDIO_LIBRARY" && reference.sourceId)
            authorized.push(
                ...(await readAuthorizedText(
                    reference.sourceId,
                    sources[index],
                )),
            );
    }
    const candidates = await getCensorshipLyricsCandidates(
        {
            artistName: target.artists[0],
            trackName: target.title,
            albumName: current.album.title,
            duration: current.duration,
        },
        { authorizedReferences: authorized },
    );
    if (candidates.status !== "found") reasonCodes.push("LYRICS_UNAVAILABLE");
    const text =
        asr?.status === "ready" && candidates.candidates.length
            ? analyzeCensorshipText({
                  durationMs: subject.durationMs,
                  words: asr.words.map(({ segmentIndex, ...word }) => ({
                      ...word,
                      segmentAvgLogprob: asr.segments[segmentIndex]?.avgLogProb,
                      vocalConfirmed:
                          asr.segments[segmentIndex]?.reliable ?? false,
                  })),
                  references: candidates.candidates,
              })
            : null;
    for (const ref of candidates.candidates) {
        references.push({
            kind:
                ref.kind === "embedded"
                    ? "LYRICS_EMBEDDED"
                    : ref.kind === "lrclib"
                      ? "LYRICS_LRCLIB"
                      : "LYRICS_PROVIDED",
            sourceId: ref.id,
            familyId: ref.familyId,
            quality: ref.quality,
            fetchedAt: new Date(ref.fetchedAt),
            contentHash: `sha256:${ref.fingerprint}`,
            locator: { id: ref.id },
        });
    }
    await advance("FINALIZE");
    for (const source of [subject, ...sources])
        await checkInput(source.input, source.observation);
    return {
        ...foldCensorshipRunResult({
            audioRevision: subject.locator.audioRevision!,
            durationMs: subject.durationMs,
            quick,
            compare: compared,
            text,
            asrAnalyzedMs: asr?.status === "ready" ? asr.durationMs : null,
            references,
            reasonCodes,
            profile: config.censorship.asrProfile,
            modelVersion: asr?.modelVersion,
        }),
        observedInputs: { subject: { ...exactStamp(subject) } },
    };
}
