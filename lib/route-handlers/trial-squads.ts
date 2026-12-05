import { ObjectId } from "mongodb";
import { authorize } from "@/lib/auth";
import { getDb, withDbTransaction } from "@/lib/db";
import { privateJson, readJson, sameOriginFailure } from "@/lib/http";
import { getTrialCandidates, hasAccessibleTrialSport, pickTrialFive, trialRosterNeedsUpdate } from "@/lib/trial-squad";
import type { AthleteDocument, TeamDocument, TrialSquadDocument } from "@/lib/types";
import { trialSquadRosterSchema, trialSquadSchema } from "@/lib/validation";
import { getAccessibleTeamIds, teamScope } from "@/lib/team-access";

type Dependencies = {
  authorize: typeof authorize;
  getDb: typeof getDb;
  withDbTransaction: typeof withDbTransaction;
  getAccessibleTeamIds: typeof getAccessibleTeamIds;
  getTrialCandidates: typeof getTrialCandidates;
  hasAccessibleTrialSport: typeof hasAccessibleTrialSport;
  pickTrialFive: typeof pickTrialFive;
  trialRosterNeedsUpdate: typeof trialRosterNeedsUpdate;
};

type PatchContext = { params: Promise<{ squadId: string }> };

export function createTrialSquadHandlers(overrides: Partial<Dependencies> = {}) {
  const authorizeRequest = overrides.authorize ?? authorize;
  const connectDb = overrides.getDb ?? getDb;
  const runTransaction = overrides.withDbTransaction ?? withDbTransaction;
  const getTeamIds = overrides.getAccessibleTeamIds ?? getAccessibleTeamIds;
  const findCandidates = overrides.getTrialCandidates ?? getTrialCandidates;
  const canUseSport = overrides.hasAccessibleTrialSport ?? hasAccessibleTrialSport;
  const selectFive = overrides.pickTrialFive ?? pickTrialFive;
  const needsRosterUpdate = overrides.trialRosterNeedsUpdate ?? trialRosterNeedsUpdate;

  async function GET() {
    const access = await authorizeRequest(["admin", "coach", "scout", "player"]);
    if (!access.user) return privateJson({ error: access.error }, access.status);
    try {
      const db = await connectDb();
      const organizationId = new ObjectId(access.user.organizationId);
      const squadQuery = access.user.role === "coach"
        ? { organizationId, createdBy: new ObjectId(access.user.id) }
        : { organizationId };
      const squads = await db.collection<TrialSquadDocument>("trialSquads").find(squadQuery).sort({ date: -1, sport: 1 }).toArray();
      if (access.user.role === "player") {
        const athleteId = access.user.athleteId ? new ObjectId(access.user.athleteId) : null;
        const athlete = athleteId ? await db.collection("athletes").findOne({ _id: athleteId, organizationId, active: true }) : null;
        if (!athlete) return privateJson({ squads: [] });
        const ownSquads = squads.filter((squad) => squad.sport === athlete.sport);
        const averageRows = await db.collection("matchScores").aggregate<{ _id: null; average: number }>([
          { $match: { organizationId, athleteId } },
          { $lookup: { from: "matches", localField: "matchId", foreignField: "_id", as: "match" } },
          { $unwind: "$match" },
          { $match: { "match.organizationId": organizationId, "match.sport": athlete.sport } },
          { $group: { _id: null, average: { $avg: "$score" } } },
        ]).toArray();
        return privateJson({ squads: ownSquads.map((squad) => ({
          id: String(squad._id), sport: squad.sport, date: squad.date,
          result: squad.athleteIds.some((id) => String(id) === String(athleteId)) ? "in" : "out",
          average: averageRows[0]?.average ?? null,
        })) });
      }

      const managerTeamIds = access.user.role === "coach" ? await getTeamIds(db, access.user) : null;
      const accessibleSports = access.user.role === "coach"
        ? new Set((await db.collection<TeamDocument>("teams").find({ organizationId, _id: { $in: managerTeamIds ?? [] } }).toArray()).map((team) => team.sport))
        : null;
      const visibleSquads = access.user.role === "coach" ? squads.filter((squad) => accessibleSports?.has(squad.sport)) : squads;
      const sports = Array.from(new Set(visibleSquads.map((squad) => squad.sport)));
      const candidatesBySport = new Map(await Promise.all(sports.map(async (sport) => [sport, await findCandidates(db, access.user!, sport)] as const)));
      const rosterIds = Array.from(new Map(visibleSquads.flatMap((squad) => squad.athleteIds.map((id) => [String(id), id] as const))).values());
      const rosterAthletes = access.user.role === "scout" || !rosterIds.length ? [] : await db.collection<AthleteDocument>("athletes")
        .find({ organizationId, _id: { $in: rosterIds }, ...teamScope(managerTeamIds) }).toArray();
      const rosterById = new Map(rosterAthletes.map((athlete) => [String(athlete._id), athlete]));
      const visible = visibleSquads.map((squad) => {
        const eligible = new Map((candidatesBySport.get(squad.sport) ?? []).map((candidate) => [candidate.id, candidate]));
        const players = squad.athleteIds.flatMap((id) => {
          const athleteId = String(id);
          const candidate = eligible.get(athleteId);
          if (access.user?.role === "scout") return candidate ? [{ id: candidate.id, name: candidate.name, average: candidate.average }] : [];
          const athlete = rosterById.get(athleteId);
          if (!athlete) return [];
          const savedAverage = squad.averages.find((item) => String(item.athleteId) === athleteId)?.average ?? null;
          return [{ id: athleteId, name: athlete.name, average: candidate?.average ?? savedAverage, ready: Boolean(candidate) }];
        });
        const updateNeeded = needsRosterUpdate(squad.athleteIds.map(String), Array.from(eligible.values()));
        return { id: String(squad._id), sport: squad.sport, date: squad.date, locked: squad.locked,
          short: squad.athleteIds.length < 5,
          ...(access.user?.role === "scout" ? {} : { needsUpdate: updateNeeded, rosterSize: squad.athleteIds.length }), players,
          candidates: access.user?.role === "scout" ? undefined : candidatesBySport.get(squad.sport) };
      });
      return privateJson({ squads: visible });
    } catch {
      return privateJson({ error: "Unable to load trial squads." }, 503);
    }
  }

  async function POST(request: Request) {
    const originFailure = sameOriginFailure(request);
    if (originFailure) return originFailure;
    const access = await authorizeRequest(["admin", "coach"]);
    if (!access.user) return privateJson({ error: access.error }, access.status);
    const body = await readJson(request);
    if (!body.ok) return privateJson({ error: body.error }, body.status);
    const parsed = trialSquadSchema.safeParse(body.body);
    if (!parsed.success) return privateJson({ error: "Choose a sport and valid squad date." }, 400);
    try {
      const organizationId = new ObjectId(access.user.organizationId);
      const created = await runTransaction(async (transactionDb, session) => {
        if (!await canUseSport(transactionDb, access.user!, parsed.data.sport, session)) {
          throw Object.assign(new Error("Choose a sport from one of your academy teams."), { status: 400 });
        }
        const candidates = await findCandidates(transactionDb, access.user!, parsed.data.sport, session);
        const selected = selectFive(candidates);
        const averages = selected.map((candidate) => ({ athleteId: new ObjectId(candidate.id), average: candidate.average }));
        if (await transactionDb.collection("trialSquads").findOne({ organizationId, sport: parsed.data.sport, date: parsed.data.date }, { session })) {
          throw Object.assign(new Error("A squad already exists for this sport and date."), { status: 409 });
        }
        const result = await transactionDb.collection("trialSquads").insertOne({
          organizationId, sport: parsed.data.sport, date: parsed.data.date,
          athleteIds: selected.map((candidate) => new ObjectId(candidate.id)), averages,
          createdBy: new ObjectId(access.user!.id), createdAt: new Date(), locked: false,
        }, { session });
        if (selected.length) await transactionDb.collection("trialSquadMembers").insertMany(selected.map((candidate) => ({
          organizationId, squadId: result.insertedId, date: parsed.data.date, sport: parsed.data.sport,
          athleteId: new ObjectId(candidate.id),
        })), { session });
        return { id: result.insertedId, selected };
      });
      return privateJson({ squad: { id: String(created.id), sport: parsed.data.sport, date: parsed.data.date, short: created.selected.length < 5, players: created.selected } }, 201);
    } catch (error) {
      if (error && typeof error === "object" && "status" in error) {
        const status = typeof error.status === "number" ? error.status : 400;
        return privateJson({ error: error instanceof Error ? error.message : "The trial squad could not be created." }, status);
      }
      if (error && typeof error === "object" && "code" in error && error.code === 11000) {
        const keyPattern = "keyPattern" in error && error.keyPattern && typeof error.keyPattern === "object"
          ? error.keyPattern as Record<string, unknown>
          : {};
        return privateJson({ error: "sport" in keyPattern ? "A squad already exists for this sport and date." : "A player can only be on one squad per date." }, 409);
      }
      return privateJson({ error: "Unable to create the trial squad." }, 503);
    }
  }

  async function PATCH(request: Request, context: PatchContext) {
    const originFailure = sameOriginFailure(request);
    if (originFailure) return originFailure;
    const access = await authorizeRequest(["admin", "coach"]);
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
      const result = await runTransaction(async (transactionDb, session) => {
        const squad = await transactionDb.collection<TrialSquadDocument>("trialSquads").findOne({ _id: squadObjectId, organizationId }, { session });
        if (!squad) throw Object.assign(new Error("Trial squad not found."), { status: 404 });
        if (access.user!.role !== "admin" && String(squad.createdBy) !== access.user!.id) throw Object.assign(new Error("You cannot change another coach’s squad."), { status: 403 });
        if (access.user!.role === "coach" && !await canUseSport(transactionDb, access.user!, squad.sport, session)) {
          throw Object.assign(new Error("You are no longer assigned to a team in this sport."), { status: 403 });
        }
        if (squad.locked) throw Object.assign(new Error("This squad is locked and cannot be changed."), { status: 409 });
        if (parsed.data.action === "lock") {
          const eligible = await findCandidates(transactionDb, access.user!, squad.sport, session);
          if (needsRosterUpdate(squad.athleteIds.map(String), eligible)) {
            throw Object.assign(new Error("The Ready roster has changed. Update the squad before locking it."), { status: 409 });
          }
          const lockedAt = new Date();
          const update = await transactionDb.collection("trialSquads").updateOne({ _id: squadObjectId, organizationId, locked: false }, { $set: { locked: true, lockedAt } }, { session });
          if (update.modifiedCount !== 1) throw Object.assign(new Error("This squad changed while you were reviewing it. Refresh and try again."), { status: 409 });
          return { locked: true, short: squad.athleteIds.length < 5 };
        }
        const athleteIds = parsed.data.athleteIds ?? [];
        if (new Set(athleteIds).size !== athleteIds.length) throw Object.assign(new Error("A player can only appear once in the squad."), { status: 400 });
        const candidates = await findCandidates(transactionDb, access.user!, squad.sport, session);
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

  async function DELETE(request: Request, context: PatchContext) {
    const originFailure = sameOriginFailure(request);
    if (originFailure) return originFailure;
    const access = await authorizeRequest(["admin", "coach"]);
    if (!access.user) return privateJson({ error: access.error }, access.status);
    const { squadId } = await context.params;
    if (!ObjectId.isValid(squadId)) return privateJson({ error: "Trial squad not found." }, 404);
    const organizationId = new ObjectId(access.user.organizationId);
    const squadObjectId = new ObjectId(squadId);

    try {
      await runTransaction(async (transactionDb, session) => {
        const squads = transactionDb.collection<TrialSquadDocument>("trialSquads");
        const squad = await squads.findOne({ _id: squadObjectId, organizationId }, { session });
        if (!squad) throw Object.assign(new Error("Trial squad not found."), { status: 404 });
        if (access.user!.role !== "admin" && String(squad.createdBy) !== access.user!.id) {
          throw Object.assign(new Error("You cannot delete another coach’s squad."), { status: 403 });
        }
        if (access.user!.role === "coach" && !await canUseSport(transactionDb, access.user!, squad.sport, session)) {
          throw Object.assign(new Error("You are no longer assigned to a team in this sport."), { status: 403 });
        }
        if (squad.locked) throw Object.assign(new Error("This squad is locked and cannot be deleted."), { status: 409 });

        const deleted = await squads.deleteOne({ _id: squadObjectId, organizationId, locked: false }, { session });
        if (deleted.deletedCount !== 1) {
          throw Object.assign(new Error("This squad changed while you were deleting it. Refresh and try again."), { status: 409 });
        }
        await transactionDb.collection("trialSquadMembers").deleteMany({ organizationId, squadId: squadObjectId }, { session });
      });
      return privateJson({ deleted: true });
    } catch (error) {
      if (error && typeof error === "object" && "status" in error) {
        return privateJson({ error: error instanceof Error ? error.message : "Squad could not be deleted." }, typeof error.status === "number" ? error.status : 400);
      }
      return privateJson({ error: "Unable to delete the trial squad." }, 503);
    }
  }

  return { GET, POST, PATCH, DELETE };
}
