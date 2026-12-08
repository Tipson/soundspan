import { PassThrough, Readable } from "node:stream";
import { once } from "node:events";
import { waitForInitialStreamAudio } from "../../utils/waitForInitialStreamAudio";

it("waits for the first bytes without consuming them", async () => {
    const body = new PassThrough();
    let ready = false;
    const result = waitForInitialStreamAudio(
        body,
        new AbortController().signal,
    ).then(() => {
        ready = true;
    });
    await Promise.resolve();
    expect(ready).toBe(false);
    body.end(Buffer.from("audio"));
    await result;
    expect(body.read()).toEqual(Buffer.from("audio"));
});

it("rejects an empty response and closes a cancelled probe", async () => {
    await expect(
        waitForInitialStreamAudio(
            Readable.from([]),
            new AbortController().signal,
        ),
    ).rejects.toMatchObject({ response: { status: 502 } });
    const body = new PassThrough();
    const closed = once(body, "close");
    const controller = new AbortController();
    const result = waitForInitialStreamAudio(body, controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    await closed;
    expect(body.destroyed).toBe(true);
});
