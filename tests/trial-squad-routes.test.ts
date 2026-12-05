import assert from "node:assert/strict";
import test from "node:test";
import { ObjectId, type ClientSession, type Db } from "mongodb";
import type { authorize } from "@/lib/auth";
import type { getDb, withDbTransaction } from "@/lib/db";
import { createTrialSquadHandlers } from "@/lib/route-handlers/trial-squads";
import type { getAccessibleTeamIds } from "@/lib/team-access";
import type { getTrialCandidates, hasAccessibleTrialSport, pickTrialFive, trialRosterNeedsUpdate, TrialCandidate } from "@/lib/trial-squad";
import type { AuthUser, TrialSquadDocument } from "@/lib/types";

const ids = {
  coach: "000000000000000000000001",
  player: "000000000000000000000002",
  otherPlayer: "000000000000000000000003",
  scout: "000000000000000000000004",
  organization: "000000000000000000000005",
  team: "000000000000000000000006",
  squad: "000000000000000000000007",
  otherSquad: "000000000000000000000008",
  athlete1: "000000000000000000000011",
  athlete2: "000000000000000000000012",
  athlete3: "000000000000000000000013",
  athlete4: "000000000000000000000014",
  athlete5: "000000000000000000000015",
  athlete6: "000000000000000000000016",
  notReady: "000000000000000000000017",
};

const coach: AuthUser = {
  id: ids.coach, organizationId: ids.organization, name: "Coach",
  email: "coach@example.test", role: "coach",
};
const scout: AuthUser = {
  id: ids.scout, organizationId: ids.organization, name: "Scout",
  email: "scout@example.test", role: "scout",
};
const player: AuthUser = {
  id: ids.player, organizationId: ids.organization, name: "Player",
  email: "player@example.test", role: "player", athleteId: ids.player,
};

const cricketCandidates: TrialCandidate[] = [
  { id: ids.athlete1, name: "Asha", team: "Cricket A", average: 12, ready: true },
  { id: ids.athlete2, name: "Bina", team: "Cricket A", average: 25, ready: true },
  { id: ids.athlete3, name: "Charu", team: "Cricket B", average: 18, ready: true },
  { id: ids.athlete4, name: "Diya", team: "Cricket B", average: 9, ready: true },
  { id: ids.athlete5, name: "Esha", team: "Cricket A", average: 21, ready: true },
  { id: ids.athlete6, name: "Farah", team: "Cricket B", average: 15, ready: true },
];

function authorizeAs(user: AuthUser): typeof authorize {
  return async () => ({ user, status: 200, error: "" });
}

function makeDb(collections: Record<string, Record<string, unknown>>): Db {
  return {
    collection(name: string) {
      const collection = collections[name];
      if (!collection) throw new Error("Unexpected collection: " + name);
      return collection;
    },
  } as unknown as Db;
}

function cursor<T>(rows: T[]) {
  const result = {
    sort: () => result,
    toArray: async () => rows,
  };
  return result;
}

function transactionFor(db: Db): typeof withDbTransaction {
  return async <T>(operation: (database: Db, session: ClientSession) => Promise<T>) => operation(db, {} as ClientSession);
}

function handlersFor(
  user: AuthUser,
  db: Db,
  overrides: Partial<{
    getAccessibleTeamIds: typeof getAccessibleTeamIds;
    getTrialCandidates: typeof getTrialCandidates;
    hasAccessibleTrialSport: typeof hasAccessibleTrialSport;
    pickTrialFive: typeof pickTrialFive;
    trialRosterNeedsUpdate: typeof trialRosterNeedsUpdate;
  }> = {},
) {
  return createTrialSquadHandlers({
    authorize: authorizeAs(user),
    getDb: (async () => db) as typeof getDb,
    withDbTransaction: transactionFor(db),
    getAccessibleTeamIds: async () => [new ObjectId(ids.team)],
    getTrialCandidates: async () => cricketCandidates,
    hasAccessibleTrialSport: async () => true,
    ...overrides,
  });
}

function postRequest(body: Record<string, unknown>) {
  return new Request("http://localhost/api/trial-squads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function patchRequest(body: Record<string, unknown>) {
  return new Request("http://localhost/api/trial-squads/" + ids.squad, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function squadRecord({
  id = ids.squad,
  sport = "Cricket",
  athleteIds = cricketCandidates.slice(0, 5).map((candidate) => candidate.id),
  locked = false,
}: {
  id?: string;
  sport?: string;
  athleteIds?: string[];
  locked?: boolean;
} = {}): TrialSquadDocument {
  return {
    _id: new ObjectId(id),
    organizationId: new ObjectId(ids.organization),
    sport,
    date: "2026-12-10",
    athleteIds: athleteIds.map((id) => new ObjectId(id)),
    averages: athleteIds.map((athleteId) => ({
      athleteId: new ObjectId(athleteId),
      average: cricketCandidates.find((candidate) => candidate.id === athleteId)?.average ?? null,
    })),
    createdBy: new ObjectId(ids.coach),
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
    locked,
  };
}

test("POST creates the top five Ready players for the selected sport", async () => {
  let savedSquad: Record<string, unknown> | undefined;
  let savedMembers: Record<string, unknown>[] = [];
  const db = makeDb({
    trialSquads: {
      findOne: async () => null,
      insertOne: async (record: Record<string, unknown>) => {
        savedSquad = record;
        return { insertedId: new ObjectId(ids.squad) };
      },
    },
    trialSquadMembers: {
      insertMany: async (records: Record<string, unknown>[]) => { savedMembers = records; },
    },
  });
  const handlers = handlersFor(coach, db);

  const response = await handlers.POST(postRequest({ sport: "Cricket", date: "2026-12-10" }));
  const body = await response.json() as { squad: { players: TrialCandidate[] } };
  const savedAthleteIds = (savedSquad?.athleteIds as ObjectId[]).map(String);

  assert.equal(response.status, 201);
  assert.deepEqual(body.squad.players.map((candidate) => candidate.id), [
    ids.athlete2, ids.athlete5, ids.athlete3, ids.athlete6, ids.athlete1,
  ]);
  assert.deepEqual(savedAthleteIds, body.squad.players.map((candidate) => candidate.id));
  assert.deepEqual(savedMembers.map((member) => String(member.athleteId)), savedAthleteIds);
});

test("POST refuses a second squad for the same sport and date", async () => {
  let insertCalls = 0;
  const db = makeDb({
    trialSquads: {
      findOne: async () => ({ _id: new ObjectId(ids.squad) }),
      insertOne: async () => { insertCalls += 1; return { insertedId: new ObjectId(ids.otherSquad) }; },
    },
    trialSquadMembers: { insertMany: async () => undefined },
  });
  const handlers = handlersFor(coach, db);

  const response = await handlers.POST(postRequest({ sport: "Cricket", date: "2026-12-10" }));
  const body = await response.json() as { error: string };

  assert.equal(response.status, 409);
  assert.match(body.error, /already exists/);
  assert.equal(insertCalls, 0);
});

test("POST refuses a player already assigned to another sport's squad on that date", async () => {
  let memberInsertCalls = 0;
  const db = makeDb({
    trialSquads: {
      findOne: async () => null,
      insertOne: async () => ({ insertedId: new ObjectId(ids.otherSquad) }),
    },
    trialSquadMembers: {
      insertMany: async () => {
        memberInsertCalls += 1;
        throw Object.assign(new Error("duplicate key"), {
          code: 11000,
          keyPattern: { organizationId: 1, date: 1, athleteId: 1 },
        });
      },
    },
  });
  const handlers = handlersFor(coach, db, {
    getTrialCandidates: async (_database, _user, sport) => sport === "Football" ? [cricketCandidates[0]!] : cricketCandidates,
  });

  const response = await handlers.POST(postRequest({ sport: "Football", date: "2026-12-10" }));
  const body = await response.json() as { error: string };

  assert.equal(response.status, 409);
  assert.match(body.error, /one squad per date/);
  assert.equal(memberInsertCalls, 1);
});

test("PATCH locks a squad and refuses later roster edits", async () => {
  const squad = squadRecord();
  let squadWrites = 0;
  const db = makeDb({
    trialSquads: {
      findOne: async () => squad,
      updateOne: async (_query: unknown, update: { $set: Partial<TrialSquadDocument> }) => {
        Object.assign(squad, update.$set);
        squadWrites += 1;
        return { matchedCount: 1, modifiedCount: 1 };
      },
    },
    trialSquadMembers: {
      deleteMany: async () => undefined,
      insertMany: async () => undefined,
    },
  });
  const handlers = handlersFor(coach, db);
  const context = { params: Promise.resolve({ squadId: ids.squad }) };

  const lockResponse = await handlers.PATCH(patchRequest({ action: "lock" }), context);
  const lockBody = await lockResponse.json() as { squad: { locked: boolean } };
  assert.equal(lockResponse.status, 200);
  assert.equal(lockBody.squad.locked, true);
  assert.equal(squad.locked, true);

  const editResponse = await handlers.PATCH(patchRequest({ action: "replace", athleteIds: cricketCandidates.slice(1, 6).map((candidate) => candidate.id) }), context);
  const editBody = await editResponse.json() as { error: string };
  assert.equal(editResponse.status, 409);
  assert.match(editBody.error, /locked/);
  assert.equal(squadWrites, 1);
});

test("PATCH rejects a non-Ready player from a squad roster", async () => {
  const squad = squadRecord();
  let squadWrites = 0;
  let memberWrites = 0;
  const db = makeDb({
    trialSquads: {
      findOne: async () => squad,
      updateOne: async () => { squadWrites += 1; return { matchedCount: 1, modifiedCount: 1 }; },
    },
    trialSquadMembers: {
      deleteMany: async () => { memberWrites += 1; },
      insertMany: async () => { memberWrites += 1; },
    },
  });
  const handlers = handlersFor(coach, db);

  const response = await handlers.PATCH(patchRequest({
    action: "replace",
    athleteIds: [ids.athlete1, ids.athlete2, ids.athlete3, ids.athlete4, ids.notReady],
  }), { params: Promise.resolve({ squadId: ids.squad }) });
  const body = await response.json() as { error: string };

  assert.equal(response.status, 400);
  assert.match(body.error, /Only Ready players/);
  assert.equal(squadWrites, 0);
  assert.equal(memberWrites, 0);
});

test("GET gives a scout only Ready squad members and their averages", async () => {
  const readyId = ids.athlete1;
  const notReadyId = ids.notReady;
  const squad = squadRecord({ athleteIds: [readyId, notReadyId] });
  squad.averages = [
    { athleteId: new ObjectId(readyId), average: 12 },
    { athleteId: new ObjectId(notReadyId), average: 2 },
  ];
  const db = makeDb({
    trialSquads: { find: () => cursor([squad]) },
  });
  const handlers = handlersFor(scout, db, {
    getTrialCandidates: async () => [cricketCandidates[0]!],
  });

  const response = await handlers.GET();
  const body = await response.json() as { squads: { players: { id: string; average: number | null }[]; candidates?: unknown; needsUpdate?: unknown }[] };

  assert.equal(response.status, 200);
  assert.deepEqual(body.squads[0]?.players, [{ id: readyId, name: "Asha", average: 12 }]);
  assert.equal("candidates" in (body.squads[0] ?? {}), false);
  assert.equal("needsUpdate" in (body.squads[0] ?? {}), false);
});

test("GET gives a player only their own in/out result and sport average", async () => {
  const ownSportIn = squadRecord({ id: ids.squad, athleteIds: [ids.player] });
  const ownSportOut = squadRecord({ id: ids.otherSquad, athleteIds: [ids.otherPlayer] });
  const otherSport = squadRecord({ id: ids.athlete6, sport: "Football", athleteIds: [ids.player] });
  const db = makeDb({
    trialSquads: { find: () => cursor([ownSportIn, ownSportOut, otherSport]) },
    athletes: { findOne: async () => ({ _id: new ObjectId(ids.player), sport: "Cricket", active: true }) },
    matchScores: { aggregate: () => ({ toArray: async () => [{ _id: null, average: 17.5 }] }) },
  });
  const handlers = handlersFor(player, db);

  const response = await handlers.GET();
  const body = await response.json() as { squads: Record<string, unknown>[] };

  assert.equal(response.status, 200);
  assert.deepEqual(body.squads, [
    { id: ids.squad, sport: "Cricket", date: "2026-12-10", result: "in", average: 17.5 },
    { id: ids.otherSquad, sport: "Cricket", date: "2026-12-10", result: "out", average: 17.5 },
  ]);
});
