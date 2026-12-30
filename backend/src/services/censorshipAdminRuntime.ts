import { config } from "../config";
import { createAdminCensorshipRouter } from "../routes/adminCensorship";
import { prisma } from "../utils/db";
import { createAdminCensorshipCatalog } from "./censorshipAdmin/catalog";
import { CensorshipAdminError } from "./censorshipAdmin/errors";
import { CensorshipAnalyzerClient } from "./censorshipAnalyzerClient";
import { inspectCensorshipInput } from "./censorshipLocalInput";
import { createCensorshipPreview } from "./censorshipOperations";
import {
    cancelCensorshipScan,
    createCensorshipScan,
    enqueueCensorshipComparison,
    getCensorshipScan,
} from "./censorshipRuns";
import { digest, eligibleTrackWhere } from "./censorshipRuns/store";
import { trackAudioDirectory } from "./trackAudioVersions";

async function observeCompareFile(
    root: string,
    filePath: string,
    library: boolean,
) {
    const { relativePath, size, modifiedNs, changedNs, device, inode } =
        await inspectCensorshipInput(root, filePath);
    if (library && relativePath.split("/").includes(".track-audio"))
        throw new CensorshipAdminError("STALE_INPUT");
    return { size, modifiedNs, changedNs, device, inode };
}

/** Wire the administrative controller to SQL and the optional exact-local clip backend. */
export function createConfiguredCensorshipRouter() {
    const root = config.music.musicPath;
    const analyzer = config.censorship.analyzerUrl
        ? new CensorshipAnalyzerClient(
              config.censorship.analyzerUrl,
              config.internalApiSecret,
          )
        : undefined;
    return createAdminCensorshipRouter({
        enabled: config.censorship.enabled,
        catalog: createAdminCensorshipCatalog({ db: prisma, musicPath: root }),
        ...(analyzer
            ? {
                  preview: createCensorshipPreview(analyzer, {
                      library: root,
                      track_audio: trackAudioDirectory(),
                  }),
              }
            : {}),
        scans: {
            createScan: ({ actorUserId, requestKey, ...body }) =>
                createCensorshipScan(actorUserId, requestKey, body),
            getScan: getCensorshipScan,
            cancelScan: cancelCensorshipScan,
            compare: ({ actorUserId, requestKey, trackId, ...body }) =>
                enqueueCensorshipComparison(
                    actorUserId,
                    requestKey,
                    trackId,
                    body,
                    async () => {
                        const ids =
                            body.reference.kind === "library"
                                ? [trackId, body.reference.trackId]
                                : [trackId];
                        const paths = await prisma.track.findMany({
                            where: { ...eligibleTrackWhere, id: { in: ids } },
                            select: { id: true, filePath: true },
                        });
                        const byId = new Map(
                            paths.map(({ id, filePath }) => [id, filePath]),
                        );
                        const subjectPath = byId.get(trackId);
                        const libraryReference =
                            body.reference.kind === "library";
                        const referencePath =
                            body.reference.kind === "library"
                                ? byId.get(body.reference.trackId)
                                : `.track-audio/${body.reference.versionId}.mp3`;
                        if (!subjectPath || !referencePath)
                            throw new CensorshipAdminError("STALE_INPUT");
                        try {
                            const [subject, reference] = await Promise.all([
                                observeCompareFile(root, subjectPath, true),
                                observeCompareFile(
                                    root,
                                    referencePath,
                                    libraryReference,
                                ),
                            ]);
                            return {
                                subject: {
                                    stamp: subject,
                                    pathFingerprint: digest(subjectPath),
                                },
                                reference: libraryReference
                                    ? {
                                          stamp: reference,
                                          pathFingerprint:
                                              digest(referencePath),
                                      }
                                    : { stamp: reference },
                            };
                        } catch {
                            throw new CensorshipAdminError("STALE_INPUT");
                        }
                    },
                ),
        },
    });
}
