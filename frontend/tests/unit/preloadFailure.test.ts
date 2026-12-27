import assert from "node:assert/strict";
import { test } from "node:test";
import {
    beginPreload,
    takeFailedPreload,
} from "../../lib/audio/preloadFailure";
import { resolveQueueAdvance } from "../../lib/audio/queue-advance-policy";

test("only the failed occurrence is skipped once, including identical references", () => {
    const item = { id: "duplicate", itemType: "track" };
    const queue = [{ id: "current", itemType: "track" }, item, item];
    const attempt = beginPreload(queue, 0, 1, 7);
    assert.equal(attempt.fail(), true);
    assert.equal(attempt.fail(), false);
    assert.equal(takeFailedPreload([...queue], 0, 7), null);
    const failed = takeFailedPreload(queue, 0, 7);
    assert.equal(failed, 1);
    assert.deepEqual(
        resolveQueueAdvance({
            action: "next",
            queue,
            currentIndex: 0,
            isShuffle: false,
            shuffleIndices: [],
            repeatMode: "off",
            canAdvanceTo: (i) => i !== failed,
        }),
        { kind: "track", index: 2 },
    );
    assert.equal(takeFailedPreload(queue, 0, 7), null);
});
test("replaced, cancelled or successful attempts cannot disqualify another target", () => {
    const queue = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const old = beginPreload(queue, 0, 1, 7);
    const newer = beginPreload(queue, 0, 2, 7);
    assert.equal(old.fail(), false);
    newer.cancel();
    assert.equal(newer.fail(), false);
    beginPreload(queue, 0, 1, 7).fail();
    assert.equal(takeFailedPreload(queue, 0, 8), null);
    const stale = beginPreload(queue, 0, 1, 8);
    queue[1] = { id: "b" };
    assert.equal(stale.fail(), false);
    const ready = beginPreload(queue, 0, 1, 8);
    ready.ready();
    assert.equal(ready.fail(), false);
    assert.equal(takeFailedPreload(queue, 0, 8), null);
});
