import type { Request, Response } from "express";
import { importResyncService } from "../services/importResyncService";
import { logger } from "../utils/logger";
import { sendInternalRouteError } from "../utils/routeErrorResponse";

const log = logger.child("AdminImportResync");

/**
 * Returns the admin kill switch, default interval, due-job counts and the most
 * recent bounded resync failure codes without exposing source URLs.
 */
export async function handleImportResyncStatus(
    _req: Request,
    res: Response,
): Promise<void> {
    try {
        res.json(await importResyncService.getAdminStatus());
    } catch (error) {
        log.error("Import resync status failed", { error });
        sendInternalRouteError(res, "Failed to get import resync status");
    }
}
