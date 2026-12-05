import { createTrialSquadHandlers } from "@/lib/route-handlers/trial-squads";

export const runtime = "nodejs";

const handlers = createTrialSquadHandlers();

export const PATCH = handlers.PATCH;
export const DELETE = handlers.DELETE;
