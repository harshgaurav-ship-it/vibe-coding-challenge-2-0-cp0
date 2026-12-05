import assert from "node:assert/strict";
import test from "node:test";
import { ObjectId, type Db } from "mongodb";
import { isTrialReady } from "@/lib/domain";
import { getTrialCandidates, hasAccessibleTrialSport, pickTrialFive, rankTrialCandidates, trialRosterNeedsUpdate, type TrialCandidate } from "@/lib/trial-squad";
import type { AuthUser } from "@/lib/types";

const sixReady: TrialCandidate[] = [
  { id: "1", name: "Asha", team: "Cricket A", average: 12, ready: true },
  { id: "2", name: "Bina", team: "Cricket A", average: 25, ready: true },
  { id: "3", name: "Charu", team: "Cricket B", average: 18, ready: true },
  { id: "4", name: "Diya", team: "Cricket B", average: 9, ready: true },
  { id: "5", name: "Esha", team: "Cricket A", average: 21, ready: true },
  { id: "6", name: "Farah", team: "Cricket B", average: 15, ready: true },
];

test("trial squad is the five highest averages in that sport", () => {
  assert.deepEqual(pickTrialFive(sixReady).map((player) => player.id), ["2", "5", "3", "6", "1"]);
});

test("a player without a score ranks last, and fewer than five remain short", () => {
  const four = rankTrialCandidates([
    ...sixReady.slice(0, 3),
    { id: "7", name: "Gita", team: "Cricket A", average: null, ready: true },
  ]);
  assert.equal(four.at(-1)?.id, "7");
  assert.equal(pickTrialFive(four).length, 4);
  assert.equal(four.length < 5, true);
});

test("a roster needs an update if a selected player stops being Ready or the eligible count changes", () => {
  const firstFive = sixReady.slice(0, 5);
  assert.equal(trialRosterNeedsUpdate(firstFive.map((player) => player.id), sixReady), false);
  assert.equal(trialRosterNeedsUpdate(["1", "2", "3", "4", "7"], sixReady), true);
  assert.equal(trialRosterNeedsUpdate(["1", "2", "3", "4"], sixReady.slice(0, 4)), false);
  assert.equal(trialRosterNeedsUpdate(["1", "2", "3"], sixReady.slice(0, 4)), true);
});

test("Ready uses exactly 75 percent attendance and two present matches", () => {
  assert.equal(isTrialReady(3, 4, 2), true);
  assert.equal(isTrialReady(2, 3, 2), false);
  assert.equal(isTrialReady(4, 4, 1), false);
  assert.equal(isTrialReady(4, 0, 2), false);
});

test("a scout's trial candidates are organization-wide and only Ready players are returned", async () => {
  const playerId = new ObjectId("000000000000000000000002");
  let athleteQuery: Record<string, unknown> | undefined;
  const db = {
    collection(name: string) {
      if (name === "athletes") return { find: (query: Record<string, unknown>) => {
        athleteQuery = query;
        return { sort: () => ({ toArray: async () => [{ _id: playerId, name: "Asha", teamName: "Cricket A" }] }) };
      } };
      if (name === "attendance") return { aggregate: (pipeline: Record<string, unknown>[]) => ({ toArray: async () =>
        (pipeline[0]?.$match as Record<string, unknown>)?.status === "present"
          ? [{ _id: playerId, matches: 2 }]
          : [{ _id: playerId, present: 3, total: 4 }]
      }) };
      if (name === "matchScores") return { aggregate: () => ({ toArray: async () => [{ _id: playerId, average: 18 }] }) };
      throw new Error(`Unexpected collection: ${name}`);
    },
  } as unknown as Db;
  const scout: AuthUser = {
    id: "000000000000000000000004", organizationId: "000000000000000000000005",
    name: "Scout", email: "scout@example.test", role: "scout",
  };

  const candidates = await getTrialCandidates(db, scout, "Cricket");

  assert.equal(athleteQuery?.teamId, undefined);
  assert.deepEqual(candidates.map((candidate) => candidate.id), [String(playerId)]);
});

test("only a sport on an accessible team can be selected", async () => {
  const teamId = new ObjectId("000000000000000000000006");
  let teamQuery: Record<string, unknown> | undefined;
  const db = {
    collection(name: string) {
      if (name !== "teams") throw new Error(`Unexpected collection: ${name}`);
      return {
        find: () => ({ toArray: async () => [{ _id: teamId }] }),
        findOne: async (query: Record<string, unknown>) => {
          teamQuery = query;
          return { _id: teamId };
        },
      };
    },
  } as unknown as Db;
  const coach: AuthUser = {
    id: "000000000000000000000001", organizationId: "000000000000000000000005",
    name: "Coach", email: "coach@example.test", role: "coach",
  };

  assert.equal(await hasAccessibleTrialSport(db, coach, "Cricket"), true);
  assert.deepEqual((teamQuery?._id as { $in: ObjectId[] }).$in.map(String), [String(teamId)]);
});
