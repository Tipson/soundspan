import {
    playbackFeedbackSchema,
    recordPlaybackFeedback,
} from "../playbackFeedback";

const mockTx = {
    playbackReport: {
        findFirst: jest.fn(),
        count: jest.fn(),
        createMany: jest.fn(),
    },
    user: {
        findMany: jest.fn().mockResolvedValue([{ id: "admin" }]),
        findUnique: jest.fn().mockResolvedValue({ username: "listener" }),
    },
    notification: { createMany: jest.fn() },
};
jest.mock("../../utils/db", () => ({
    prisma: {
        $transaction: (fn: (tx: typeof mockTx) => unknown) => fn(mockTx),
    },
}));
jest.mock("../playbackDiagnosticJournal", () => ({}));
jest.mock("../../utils/logger", () => ({ logger: { child: jest.fn() } }));

const fields = {
    reportTrackId: "vk:-42_1",
    reportSource: "vk",
    reportSourceId: "-42_1",
    reason: "censored",
    currentTimeSec: 43.5,
    sourceKind: "network",
    reporterId: "forged",
};
const submit = () => recordPlaybackFeedback("user", "evt", 1000, fields);

beforeEach(() => {
    jest.clearAllMocks();
    mockTx.playbackReport.count.mockResolvedValue(0);
    mockTx.playbackReport.createMany.mockResolvedValue({ count: 1 });
});

test.each([
    "wrong_version",
    "broken",
    "censored",
    "other",
    "interruption",
    "no_sound",
])("accepts %s", (reason) => {
    expect(
        playbackFeedbackSchema.safeParse({ ...fields, reason }).success,
    ).toBe(true);
});

test("persists authenticated user, position and target before notification", async () => {
    await submit();
    expect(mockTx.playbackReport.createMany).toHaveBeenCalledWith({
        skipDuplicates: true,
        data: expect.objectContaining({
            userId: "user",
            eventId: "evt",
            source: "vk",
            sourceId: "-42_1",
            position: 43.5,
            observedAt: new Date(1000),
            sourceKind: "network",
        }),
    });
    expect(mockTx.notification.createMany).toHaveBeenCalledTimes(1);
});

test("duplicate delivery does not notify twice", async () => {
    mockTx.playbackReport.createMany.mockResolvedValue({ count: 0 });
    await submit();
    expect(mockTx.notification.createMany).not.toHaveBeenCalled();
});

test("a burst cannot fan out unlimited notifications", async () => {
    mockTx.playbackReport.count.mockResolvedValue(10);
    expect(await submit()).toBe("throttled");
    expect(mockTx.playbackReport.createMany).not.toHaveBeenCalled();
    expect(mockTx.notification.createMany).not.toHaveBeenCalled();
});

test("another event for the same recent complaint is acknowledged only", async () => {
    mockTx.playbackReport.findFirst.mockResolvedValueOnce({ id: "known" });
    await submit();
    expect(mockTx.playbackReport.createMany).not.toHaveBeenCalled();
});
