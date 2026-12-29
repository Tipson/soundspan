import {
    findCensorshipReferences,
    type CensorshipLibraryRecording,
    type CensorshipReferenceAccess,
} from "../references";

const track = (
    id: string,
    patch: Partial<CensorshipLibraryRecording> = {},
): CensorshipLibraryRecording => ({
    id,
    title: "Тихий Ветер",
    artists: ["Синтетическая Группа", "Guest"],
    durationSeconds: 100,
    audioRevision: `sha256:${id}`,
    ...patch,
});
const mbid = "5fbeaafc-3fcf-4359-9110-e4b26de8d99a";
const isrc = "RAA1B2412345";
const draft = "f30dc031-5af6-47c7-bff1-928392e43fb7";
const access = (
    local: CensorshipLibraryRecording[],
    patch: Partial<CensorshipReferenceAccess> = {},
): CensorshipReferenceAccess => ({
    discoverLibrary: jest.fn().mockResolvedValue(local),
    readApproved: jest.fn().mockResolvedValue(null),
    ...patch,
});

describe("censorship reference admission", () => {
    it("ranks exact MBID, ISRC, and conservative metadata, caps results, and never opens discovery hits", async () => {
        const subject = track("subject", { recordingMbid: mbid, isrc });
        const deps = access([
            track("bad-remix", {
                title: "Тихий Ветер (Remix)",
                recordingMbid: mbid,
            }),
            track("bad-live", { title: "Тихий Ветер (Live at Hall)", isrc }),
            track("different-credit", { artists: ["Синтетическая Группа"] }),
            track("same-bytes", {
                audioRevision: subject.audioRevision,
                recordingMbid: mbid,
            }),
            track("long", { durationSeconds: 130, recordingMbid: mbid }),
            track("meta-4", { durationSeconds: 103 }),
            track("isrc", { title: "Radio title", isrc: "RA-A1B-24-12345" }),
            track("meta-3", { durationSeconds: 102 }),
            track("mbid", { title: "Alternate title", recordingMbid: mbid }),
            track("meta-1", {
                title: "Тихий Ветер [Clean]",
                durationSeconds: 100,
            }),
            track("meta-2", { durationSeconds: 101 }),
        ]);
        const result = await findCensorshipReferences(subject, [], deps);
        expect(
            result.candidates.map((candidate) => [
                candidate.locator,
                candidate.identitySource,
            ]),
        ).toEqual([
            [{ kind: "library", trackId: "mbid" }, "recording_mbid"],
            [{ kind: "library", trackId: "isrc" }, "isrc"],
            [{ kind: "library", trackId: "meta-1" }, "exact_metadata"],
            [{ kind: "library", trackId: "meta-2" }, "exact_metadata"],
            [{ kind: "library", trackId: "meta-3" }, "exact_metadata"],
        ]);
        expect(result.candidates[2]).toMatchObject({
            versionMarkers: ["clean"],
            quality: "metadata_only",
            audioAuthorized: false,
        });
        expect(result.audioReferences).toEqual([]);
        expect(deps.readApproved).not.toHaveBeenCalled();
    });

    it("pins exact authorized draft/track and hash, caps audio at two, never leaks caller path", async () => {
        const subject = track("subject");
        const draftLocator = { kind: "draft", versionId: draft } as const;
        const localLocator = {
            kind: "library",
            trackId: "approved-two",
            path: "/fake/private",
        } as const;
        const deps = access([], {
            readApproved: jest
                .fn()
                .mockImplementation(async (_subject, locator) => ({
                    locator,
                    audioRevision:
                        locator.kind === "draft"
                            ? "verified-draft"
                            : "verified-library",
                })),
        });
        const result = await findCensorshipReferences(
            subject,
            [
                draftLocator,
                localLocator,
                { kind: "library", trackId: "ignored" },
            ],
            deps,
        );
        expect(deps.readApproved).toHaveBeenNthCalledWith(
            1,
            "subject",
            draftLocator,
        );
        expect(deps.readApproved).toHaveBeenNthCalledWith(2, "subject", {
            kind: "library",
            trackId: "approved-two",
        });
        expect(deps.readApproved).toHaveBeenCalledTimes(2);
        expect(result.audioReferences).toMatchObject([
            {
                locator: {
                    kind: "draft",
                    targetTrackId: "subject",
                    versionId: draft,
                },
                audioRevision: "verified-draft",
                identitySource: "admin_selected",
                quality: "metadata_only",
            },
            {
                locator: { kind: "library", trackId: "approved-two" },
                audioRevision: "verified-library",
                audioAuthorized: true,
            },
        ]);
        expect(JSON.stringify(result)).not.toContain("/fake/private");
    });

    it("rejects obsolete or foreign exact IDs, same stream and malformed path-like input", async () => {
        const subject = track("subject");
        const deps = access([], {
            readApproved: jest
                .fn()
                .mockResolvedValueOnce({
                    locator: { kind: "draft", versionId: "other" },
                    audioRevision: "new",
                })
                .mockResolvedValueOnce({
                    locator: { kind: "library", trackId: "copy" },
                    audioRevision: subject.audioRevision,
                }),
        });
        const result = await findCensorshipReferences(
            subject,
            [
                { kind: "draft", versionId: draft },
                { kind: "library", trackId: "copy" },
                { kind: "library", trackId: "../etc" },
            ],
            deps,
        );
        expect(result.audioReferences).toEqual([]);
        expect(deps.readApproved).toHaveBeenCalledTimes(2);
        expect(result.rejectedApprovals).toEqual([
            "UNAVAILABLE",
            "DUPLICATE_AUDIO",
            "INVALID_ID",
        ]);
    });

    it("uses metadata-only MusicBrainz only after no local match and with known duration", async () => {
        const lookupMusicBrainz = jest.fn().mockResolvedValue({
            recordingMbid: mbid,
            isrc: null,
            confidence: 0.94,
        });
        const deps = access([], { lookupMusicBrainz });
        expect(
            await findCensorshipReferences(track("subject"), [], deps),
        ).toMatchObject({
            metadataIdentity: {
                recordingMbid: mbid,
                identitySource: "musicbrainz_metadata",
                quality: "metadata_only",
            },
            audioReferences: [],
        });
        expect(lookupMusicBrainz).toHaveBeenCalledTimes(1);
        const depsWithLocal = access([track("local")], { lookupMusicBrainz });
        await findCensorshipReferences(track("subject"), [], depsWithLocal);
        await findCensorshipReferences(
            track("subject", { durationSeconds: 0 }),
            [],
            deps,
        );
        expect(lookupMusicBrainz).toHaveBeenCalledTimes(1);
    });
});
