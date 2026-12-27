import { createResolutionSingleFlight } from "../musicSources/resolutionSingleFlight";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((a, b) => {
        resolve = a;
        reject = b;
    });
    return { promise, resolve, reject };
}
const identity = {
    principal: "a",
    source: "vk:1_2",
    representation: "original",
    range: "bytes=0-0",
    ifRange: '"v1"',
};

describe("bounded immutable resolution single-flight", () => {
    it("coalesces only the exact principal, source, representation and allowed parameters", async () => {
        const flight = createResolutionSingleFlight<string>(16);
        const pending = deferred<string>();
        const work = jest.fn(() => pending.promise);
        const first = flight.run(identity, new AbortController().signal, work);
        const same = flight.run(
            { ...identity },
            new AbortController().signal,
            work,
        );
        const others = [
            { ...identity, principal: "b" },
            { ...identity, source: "vk:1_3" },
            { ...identity, representation: "other" },
            { ...identity, range: "bytes=0-1" },
            { ...identity, ifRange: '"v2"' },
        ].map((key) => flight.run(key, new AbortController().signal, work));
        await Promise.resolve();
        expect(work).toHaveBeenCalledTimes(6);
        pending.resolve("lease");
        await expect(Promise.all([first, same, ...others])).resolves.toEqual(
            Array(7).fill("lease"),
        );
    });

    it("one cancellation leaves the other waiter alive; last cancellation aborts upstream", async () => {
        const flight = createResolutionSingleFlight<string>(2);
        const a = new AbortController(),
            b = new AbortController();
        let upstream!: AbortSignal;
        const work = jest.fn((signal: AbortSignal) => {
            upstream = signal;
            return new Promise<string>((_, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), {
                    once: true,
                }),
            );
        });
        const first = flight.run(identity, a.signal, work);
        const second = flight.run(identity, b.signal, work);
        const rejectedA = expect(first).rejects.toBeDefined();
        const rejectedB = expect(second).rejects.toBeDefined();
        await Promise.resolve();
        a.abort(new Error("first"));
        await rejectedA;
        expect(upstream.aborted).toBe(false);
        b.abort(new Error("last"));
        await rejectedB;
        expect(upstream.aborted).toBe(true);
    });

    it("does not reuse failed, completed or all-cancelled work, including late settlement", async () => {
        const flight = createResolutionSingleFlight<string>(1);
        const old = deferred<string>();
        const a = new AbortController();
        const first = flight.run(identity, a.signal, () => old.promise);
        const rejected = expect(first).rejects.toBeDefined();
        await Promise.resolve();
        a.abort(new Error("cancel"));
        await rejected;
        const next = deferred<string>();
        const work = jest.fn(() => next.promise);
        await expect(
            flight.run(identity, new AbortController().signal, work),
        ).rejects.toMatchObject({ code: "busy" });
        await expect(
            flight.run(
                { ...identity, source: "other" },
                new AbortController().signal,
                work,
            ),
        ).rejects.toMatchObject({ code: "busy" });
        expect(work).not.toHaveBeenCalled();
        old.resolve("stale");
        await new Promise((resolve) => setImmediate(resolve));
        const second = flight.run(identity, new AbortController().signal, work);
        next.resolve("new");
        await expect(second).resolves.toBe("new");
        await expect(
            flight.run(identity, new AbortController().signal, async () => {
                throw new Error("fault");
            }),
        ).rejects.toThrow("fault");
        await expect(
            flight.run(
                identity,
                new AbortController().signal,
                async () => "again",
            ),
        ).resolves.toBe("again");
    });

    it("rejects admission above capacity without starting extra work", async () => {
        const flight = createResolutionSingleFlight<string>(1);
        const pending = deferred<string>();
        const first = flight.run(
            identity,
            new AbortController().signal,
            () => pending.promise,
        );
        const work = jest.fn(async () => "unexpected");
        await expect(
            flight.run(
                { ...identity, source: "other" },
                new AbortController().signal,
                work,
            ),
        ).rejects.toBeDefined();
        expect(work).not.toHaveBeenCalled();
        pending.resolve("done");
        await first;
    });
});
