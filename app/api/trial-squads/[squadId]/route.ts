import { ObjectId } from "mongodb";
import { authorize } from "@/lib/auth";
import { withDbTransaction } from "@/lib/db";
import { privateJson, readJson, sameOriginFailure } from "@/lib/http";
import { getTrialCandidates, hasAccessibleTrialSport, trialRosterNeedsUpdate } from "@/lib/trial-squad";
import { trialSquadRosterSchema } from "@/lib/validation";
import type { TrialSquadDocument } from "@/lib/types";

export const runtime = "nodejs";

type Context = { params: Promise<{ squadId: string }> };

export async function PATCH(request: Request, context: Context) {
  const originFailure = sameOriginFailure(request);
  if (originFailure) return originFailure;
  const access = await authorize(["admin", "coach"]);
  if (!access.user) return privateJson({ error: access.error }, access.status);
  const { squadId } = await context.params;
  if (!ObjectId.isValid(squadId)) return privateJson({ error: "Trial squad not found." }, 404);
  const body = await readJson(request);
  if (!body.ok) return privateJson({ error: body.error }, body.status);
  const parsed = trialSquadRosterSchema.safeParse(body.body);
  if (!parsed.success) return privateJson({ error: "Choose up to five Ready players." }, 400);
  const organizationId = new ObjectId(access.user.organizationId);
  const squadObjectId = new ObjectId(squadId);
  try {
    const result = await withDbTransaction(async (transactionDb, session) => {
      const squad = await transactionDb.collection<TrialSquadDocument>("trialSquads").findOne({ _id: squadObjectId, organizationId }, { session });
      if (!squad) throw Object.assign(new Error("Trial squad not found."), { status: 404 });
      if (access.user!.role !== "admin" && String(squad.createdBy) !== access.user!.id) throw Object.assign(new Error("You cannot change another coach’s squad."), { status: 403 });
      if (access.user!.role === "coach" && !await hasAccessibleTrialSport(transactionDb, access.user!, squad.sport, session)) {
        throw Object.assign(new Error("You are no longer assigned to a team in this sport."), { status: 403 });
      }
      if (squad.locked) throw Object.assign(new Error("This squad is locked and cannot be changed."), { status: 409 });
      if (parsed.data.action === "lock") {
        const eligible = await getTrialCandidates(transactionDb, access.user!, squad.sport, session);
        if (trialRosterNeedsUpdate(squad.athleteIds.map(String), eligible)) {
          throw Object.assign(new Error("The Ready roster has changed. Update the squad before locking it."), { status: 409 });
        }
        const lockedAt = new Date();
        const update = await transactionDb.collection("trialSquads").updateOne({ _id: squadObjectId, organizationId, locked: false }, { $set: { locked: true, lockedAt } }, { session });
        if (update.modifiedCount !== 1) throw Object.assign(new Error("This squad changed while you were reviewing it. Refresh and try again."), { status: 409 });
        return { locked: true, short: squad.athleteIds.length < 5 };
      }
      const athleteIds = parsed.data.athleteIds ?? [];
      if (new Set(athleteIds).size !== athleteIds.length) throw Object.assign(new Error("A player can only appear once in the squad."), { status: 400 });
      const candidates = await getTrialCandidates(transactionDb, access.user!, squad.sport, session);
      if (athleteIds.length !== Math.min(5, candidates.length)) throw Object.assign(new Error("Include every Ready player when fewer than five qualify, or choose five players."), { status: 400 });
      const candidateById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
      if (athleteIds.some((id) => !candidateById.has(id))) throw Object.assign(new Error("Only Ready players of this sport can be selected."), { status: 400 });
      const selected = athleteIds.map((id) => candidateById.get(id)!);
      const averages = selected.map((candidate) => ({ athleteId: new ObjectId(candidate.id), average: candidate.average }));
      const update = await transactionDb.collection("trialSquads").updateOne({ _id: squadObjectId, organizationId, locked: false }, { $set: { athleteIds: athleteIds.map((id) => new ObjectId(id)), averages } }, { session });
      if (update.matchedCount !== 1) throw Object.assign(new Error("This squad changed while you were editing it. Refresh and try again."), { status: 409 });
      await transactionDb.collection("trialSquadMembers").deleteMany({ organizationId, squadId: squadObjectId }, { session });
      if (selected.length) await transactionDb.collection("trialSquadMembers").insertMany(selected.map((candidate) => ({
        organizationId, squadId: squadObjectId, date: squad.date, sport: squad.sport, athleteId: new ObjectId(candidate.id),
      })), { session });
      return { locked: false, short: selected.length < 5, players: selected };
    });
    return privateJson({ squad: result });
  } catch (error) {
    if (error && typeof error === "object" && "status" in error) return privateJson({ error: error instanceof Error ? error.message : "Squad could not be updated." }, typeof error.status === "number" ? error.status : 400);
    if (error && typeof error === "object" && "code" in error && error.code === 11000) return privateJson({ error: "A player can only be on one squad per date." }, 409);
    return privateJson({ error: "Unable to update the trial squad." }, 503);
  }
}
