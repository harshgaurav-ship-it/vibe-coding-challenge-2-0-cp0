import { createTrialSquadHandlers } from "@/lib/route-handlers/trial-squads";

export const runtime = "nodejs";

const handlers = createTrialSquadHandlers();

export const GET = handlers.GET;
export const POST = handlers.POST;
