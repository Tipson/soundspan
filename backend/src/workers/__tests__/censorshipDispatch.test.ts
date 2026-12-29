import { dispatchCensorshipBatch } from "../censorshipDispatch";

const first = {
    runId: "r1",
    generation: 1,
    stage: "PREPARE",
    deliverySeq: 3,
} as const;
const second = {
    runId: "r2",
    generation: 1,
    stage: "ASR",
    deliverySeq: 4,
} as const;

it("keeps SQL as recovery authority when a Redis wakeup fails", async () => {
    const plan = jest.fn().mockResolvedValue(null);
    const reserve = jest
        .fn()
        .mockResolvedValueOnce([first, second])
        .mockResolvedValueOnce([{ ...first, deliverySeq: 5 }]);
    const publish = jest
        .fn()
        .mockRejectedValueOnce(new Error("redis disconnected"));
    const report = jest.fn();
    await expect(
        dispatchCensorshipBatch({ plan, reserve, publish, report }),
    ).resolves.toEqual({ dispatched: 1, deferred: 1 });
    expect(publish.mock.calls).toEqual([
        [first, "censor-r1-3"],
        [second, "censor-r2-4"],
    ]);
    await expect(
        dispatchCensorshipBatch({ plan, reserve, publish, report }),
    ).resolves.toEqual({ dispatched: 1, deferred: 0 });
    expect(publish).toHaveBeenLastCalledWith(
        { ...first, deliverySeq: 5 },
        "censor-r1-5",
    );
    expect(report).toHaveBeenCalledWith("BROKER_UNAVAILABLE");
});

it("does not starve already-planned SQL jobs if planning the next page fails", async () => {
    const plan = jest.fn().mockRejectedValue(new Error("temporary DB issue"));
    const reserve = jest.fn().mockResolvedValue([first]);
    const publish = jest.fn();
    const report = jest.fn();
    await expect(
        dispatchCensorshipBatch({ plan, reserve, publish, report }),
    ).resolves.toEqual({ dispatched: 1, deferred: 0 });
    expect(reserve).toHaveBeenCalledWith(16);
    expect(report).toHaveBeenCalledWith("PLANNING_UNAVAILABLE");
});
