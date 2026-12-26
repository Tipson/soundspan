import { prisma } from "../../utils/db";
import {
    readLegacyYouTubeRecoveryRecording,
    readYouTubeRecoveryRecording,
} from "../musicSources/youtubeRecoveryRecording";

jest.mock("../../utils/db", () => ({
    prisma: { trackYtMusic: { findFirst: jest.fn(), findUnique: jest.fn() } },
}));

const stored = { title: "Recording", artist: "Lead", duration: 180 };
const display = {
    title: stored.title,
    artists: [stored.artist],
    duration: stored.duration,
    contentVersion: "unknown" as const,
};

it("uses the stored artist credit and rejects invalid stored duration", async () => {
    const lookup = jest.mocked(prisma.trackYtMusic.findUnique);
    lookup.mockResolvedValueOnce(stored as never);
    await expect(readYouTubeRecoveryRecording("12345678901")).resolves.toEqual({
        ...display,
        artistCredit: "primary",
    });
    lookup.mockResolvedValueOnce({ ...stored, duration: 0 } as never);
    await expect(
        readYouTubeRecoveryRecording("12345678901"),
    ).resolves.toBeNull();
    lookup.mockResolvedValueOnce(null);
    await expect(
        readYouTubeRecoveryRecording("12345678901"),
    ).resolves.toBeNull();
});

it("requires a stored match before treating a legacy artist string as a lead credit", async () => {
    const lookup = jest.mocked(prisma.trackYtMusic.findFirst);
    lookup
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: "stored" } as never);
    await expect(readLegacyYouTubeRecoveryRecording(display)).resolves.toBe(
        display,
    );
    await expect(readLegacyYouTubeRecoveryRecording(display)).resolves.toEqual({
        ...display,
        artistCredit: "primary",
    });
    expect(lookup).toHaveBeenCalledWith({
        where: stored,
        select: { id: true },
    });
});

it.each([
    { ...display, artists: ["Lead", "Guest"] },
    { ...display, duration: 180.5 },
    { ...display, isrc: "USAAA2600001" },
    { ...display, contentVersion: "explicit" as const },
])(
    "preserves an existing recording identity without inferring lead credit",
    async (recording) => {
        await expect(
            readLegacyYouTubeRecoveryRecording(recording),
        ).resolves.toBe(recording);
        expect(prisma.trackYtMusic.findFirst).not.toHaveBeenCalled();
    },
);
