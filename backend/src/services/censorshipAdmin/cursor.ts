import { createHash } from "node:crypto";
import { z } from "zod";
import type { ListInput } from "./contracts";
import { CensorshipAdminError } from "./errors";
import { exactId } from "./schemas";

const cursorSchema = z.strictObject({
    v: z.literal(1),
    filters: z.string().regex(/^[0-9a-f]{64}$/),
    trackId: exactId,
    value: z.number().nullable(),
});

/** A descending sort position with an ascending track-ID tie break. */
export type ListPosition = { trackId: string; value: number | null };

function filterFingerprint(input: ListInput): string {
    return createHash("sha256")
        .update(
            JSON.stringify([
                input.sort,
                input.q || null,
                input.jobState,
                input.decision,
                input.reviewState,
                input.kind,
                input.minPriority,
                input.minProbability,
            ]),
        )
        .digest("hex");
}

/** Encode the keyset boundary, independently of page size. */
export function encodeListCursor(
    input: ListInput,
    position: ListPosition,
): string {
    return Buffer.from(
        JSON.stringify({
            v: 1,
            filters: filterFingerprint(input),
            ...position,
        }),
    ).toString("base64url");
}

/** Validate an opaque cursor; it never broadens the caller's current filters. */
export function decodeListCursor(input: ListInput): ListPosition | undefined {
    if (!input.cursor) return;
    try {
        const bytes = Buffer.from(input.cursor, "base64url");
        if (bytes.toString("base64url") !== input.cursor) throw new Error();
        const { trackId, value, filters } = cursorSchema.parse(
            JSON.parse(bytes.toString("utf8")),
        );
        if (filters !== filterFingerprint(input)) throw new Error();
        const valid =
            input.sort === "updated_desc"
                ? Number.isSafeInteger(value) &&
                  value! >= 0 &&
                  value! <= 8.64e15
                : value === null ||
                  (input.sort === "priority_desc"
                      ? Number.isInteger(value) && value >= 0 && value <= 100
                      : value >= 0 && value <= 1);
        if (!valid) throw new Error();
        return { trackId, value };
    } catch {
        throw new CensorshipAdminError("INVALID_QUERY");
    }
}
