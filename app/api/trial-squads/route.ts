import { ObjectId } from "mongodb";
import { authorize } from "@/lib/auth";
import { getDb, withDbTransaction } from "@/lib/db";
import { privateJson, readJson, sameOriginFailure } from "@/lib/http";
import { getTrialCandidates, hasAccessibleTrialSport, pickTrialFive, trialRosterNeedsUpdate } from "@/lib/trial-squad";
import { trialSquadSchema } from "@/lib/validation";
import type { AthleteDocument, TeamDocument, TrialSquadDocument } from "@/lib/types";
import { getAccessibleTeamIds, teamScope } from "@/lib/team-access";

export const runtime = "nodejs";

export async function GET() {
  const access = await authorize(["admin", "coach", "scout", "player"]);
  if (!access.user) return privateJson({ error: access.error }, access.status);
  try {
    const db = await getDb();
    const organizationId = new ObjectId(access.user.organizationId);
    const squadQuery = access.user.role === "coach" ? { organizationId, createdBy: new ObjectId(access.user.id) } : { organizationId };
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

    const managerTeamIds = access.user.role === "coach" ? await getAccessibleTeamIds(db, access.user) : null;
    const accessibleSports = access.user.role === "coach"
      ? new Set((await db.collection<TeamDocument>("teams").find({ organizationId, _id: { $in: managerTeamIds ?? [] } }).toArray()).map((team) => team.sport))
      : null;
    const visibleSquads = access.user.role === "coach" ? squads.filter((squad) => accessibleSports?.has(squad.sport)) : squads;
    const sports = Array.from(new Set(visibleSquads.map((squad) => squad.sport)));
    const candidatesBySport = new Map(await Promise.all(sports.map(async (sport) => [sport, await getTrialCandidates(db, access.user!, sport)] as const)));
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
      const needsUpdate = trialRosterNeedsUpdate(squad.athleteIds.map(String), Array.from(eligible.values()));
      return { id: String(squad._id), sport: squad.sport, date: squad.date, locked: squad.locked,
        short: squad.athleteIds.length < 5,
        ...(access.user?.role === "scout" ? {} : { needsUpdate, rosterSize: squad.athleteIds.length }), players,
        candidates: access.user?.role === "scout" ? undefined : candidatesBySport.get(squad.sport) };
    });
    return privateJson({ squads: visible });
  } catch {
    return privateJson({ error: "Unable to load trial squads." }, 503);
  }
}

export async function POST(request: Request) {
  const originFailure = sameOriginFailure(request);
  if (originFailure) return originFailure;
  const access = await authorize(["admin", "coach"]);
  if (!access.user) return privateJson({ error: access.error }, access.status);
  const body = await readJson(request);
  if (!body.ok) return privateJson({ error: body.error }, body.status);
  const parsed = trialSquadSchema.safeParse(body.body);
  if (!parsed.success) return privateJson({ error: "Choose a sport and valid squad date." }, 400);
  try {
    const organizationId = new ObjectId(access.user.organizationId);
    const created = await withDbTransaction(async (transactionDb, session) => {
      if (!await hasAccessibleTrialSport(transactionDb, access.user!, parsed.data.sport, session)) {
        throw Object.assign(new Error("Choose a sport from one of your academy teams."), { status: 400 });
      }
      const candidates = await getTrialCandidates(transactionDb, access.user!, parsed.data.sport, session);
      const selected = pickTrialFive(candidates);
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
