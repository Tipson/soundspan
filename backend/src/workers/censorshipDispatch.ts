import type { CensorshipDelivery } from "../services/censorshipRuns/types";

/** Reserve bounded SQL deliveries and send only minimal durable identifiers to Bull. */
export async function dispatchCensorshipBatch({
    plan,
    planAutoscan,
    reserve,
    publish,
    report,
}: {
    plan(): Promise<unknown>;
    planAutoscan?(): Promise<unknown>;
    reserve(limit: number): Promise<CensorshipDelivery[]>;
    publish(job: CensorshipDelivery, jobId: string): Promise<unknown>;
    report(code: "PLANNING_UNAVAILABLE" | "BROKER_UNAVAILABLE"): void;
}): Promise<{ dispatched: number; deferred: number }> {
    for (const planner of [plan, planAutoscan]) {
        if (!planner) continue;
        try {
            await planner();
        } catch {
            report("PLANNING_UNAVAILABLE");
        }
    }
    const jobs = await reserve(16);
    const sent = await Promise.allSettled(
        jobs.map((job) =>
            publish(job, `censor-${job.runId}-${job.deliverySeq}`),
        ),
    );
    const deferred = sent.filter((item) => item.status === "rejected").length;
    if (deferred) report("BROKER_UNAVAILABLE");
    // Nothing is completed in SQL here. The dispatch reservation expires if
    // Redis loses it or this process dies after the database commit.
    return { dispatched: jobs.length - deferred, deferred };
}
