import { ObjectId, type ClientSession, type Db } from "mongodb";
import { isTrialReady } from "@/lib/domain";
import { getAccessibleTeamIds } from "@/lib/team-access";
import type { AuthUser, AthleteDocument, TeamDocument } from "@/lib/types";

export type TrialCandidate = {
  id: string;
  name: string;
  team: string;
  average: number | null;
  ready: boolean;
};

export function rankTrialCandidates(candidates: TrialCandidate[]) {
  return [...candidates].sort((a, b) => {
    if (a.average === null && b.average !== null) return 1;
    if (a.average !== null && b.average === null) return -1;
    return (b.average ?? 0) - (a.average ?? 0) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  });
}

export async function getTrialCandidates(db: Db, user: AuthUser, sport: string, session?: ClientSession) {
  const organizationId = new ObjectId(user.organizationId);
  const teamIds = user.role === "scout" ? null : await getAccessibleTeamIds(db, user, session);
  const query: Record<string, unknown> = { organizationId, active: true, sport };
  if (teamIds !== null) query.teamId = { $in: teamIds };
  const athletes = await db.collection<AthleteDocument>("athletes").find(query, { session }).sort({ name: 1 }).toArray();
  if (!athletes.length) return [] as TrialCandidate[];

  const [attendance, matchesPlayed, scores] = await Promise.all([
    db.collection("attendance").aggregate<{ _id: ObjectId; present: number; total: number }>([
      { $match: { organizationId, athleteId: { $in: athletes.map((item) => item._id) } } },
      { $lookup: { from: "sessions", localField: "sessionId", foreignField: "_id", as: "session" } },
      { $unwind: "$session" },
      { $match: { "session.organizationId": organizationId, "session.status": "closed" } },
      { $group: { _id: "$athleteId", present: { $sum: { $cond: [{ $eq: ["$status", "present"] }, 1, 0] } }, total: { $sum: 1 } } },
    ], { session }).toArray(),
    db.collection("attendance").aggregate<{ _id: ObjectId; matches: number }>([
      { $match: { organizationId, status: "present", athleteId: { $in: athletes.map((item) => item._id) } } },
      { $lookup: { from: "sessions", localField: "sessionId", foreignField: "_id", as: "session" } },
      { $unwind: "$session" },
      { $match: { "session.organizationId": organizationId, "session.status": "closed" } },
      { $lookup: { from: "matches", localField: "sessionId", foreignField: "sessionId", as: "match" } },
      { $unwind: "$match" },
      { $match: { "match.organizationId": organizationId } },
      { $group: { _id: "$athleteId", matches: { $sum: 1 } } },
    ], { session }).toArray(),
    db.collection("matchScores").aggregate<{ _id: ObjectId; average: number }>([
      { $match: { organizationId, athleteId: { $in: athletes.map((item) => item._id) } } },
      { $lookup: { from: "matches", localField: "matchId", foreignField: "_id", as: "match" } },
      { $unwind: "$match" },
      { $match: { "match.organizationId": organizationId, "match.sport": sport } },
      { $group: { _id: "$athleteId", average: { $avg: "$score" } } },
    ], { session }).toArray(),
  ]);
  const attendanceById = new Map(attendance.map((item) => [String(item._id), item]));
  const matchesById = new Map(matchesPlayed.map((item) => [String(item._id), item.matches]));
  const scoreById = new Map(scores.map((item) => [String(item._id), item]));
  const readyCandidates = athletes.flatMap((athlete) => {
    const record = attendanceById.get(String(athlete._id));
    const score = scoreById.get(String(athlete._id));
    const ready = isTrialReady(record?.present ?? 0, record?.total ?? 0, matchesById.get(String(athlete._id)) ?? 0);
    if (!ready) return [];
    return [{ id: String(athlete._id), name: athlete.name, team: athlete.teamName, average: score?.average ?? null, ready }];
  });
  return rankTrialCandidates(readyCandidates);
}

export function pickTrialFive(candidates: TrialCandidate[]) {
  return rankTrialCandidates(candidates).slice(0, 5);
}

export function trialRosterNeedsUpdate(athleteIds: readonly string[], candidates: readonly TrialCandidate[]) {
  const eligibleIds = new Set(candidates.map((candidate) => candidate.id));
  return athleteIds.length !== Math.min(5, candidates.length) || athleteIds.some((id) => !eligibleIds.has(id));
}

export async function hasAccessibleTrialSport(db: Db, user: AuthUser, sport: string, session?: ClientSession) {
  const organizationId = new ObjectId(user.organizationId);
  const teamIds = await getAccessibleTeamIds(db, user, session);
  const query: Record<string, unknown> = { organizationId, sport };
  if (teamIds !== null) query._id = { $in: teamIds };
  return Boolean(await db.collection<TeamDocument>("teams").findOne(query, { projection: { _id: 1 }, session }));
}
