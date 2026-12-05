import assert from "node:assert/strict";
import test from "node:test";
import { todayInAcademyTimezone } from "@/lib/dates";
import { athleteSchema } from "@/lib/validation";

test("academy date defaults are canonical and use the Asia/Kolkata calendar day", () => {
  assert.equal(todayInAcademyTimezone(new Date("2026-12-04T20:00:00.000Z")), "2026-12-05");
  assert.equal(todayInAcademyTimezone(new Date("2026-12-05T20:00:00.000Z")), "2026-12-06");
});

test("athlete details from the form validate when a joined date is supplied", () => {
  const athlete = {
    name: "Harsh Gaurav",
    age: 20,
    studentId: "DSA-1047",
    sport: "Athletics",
    teamId: "000000000000000000000006",
    year: "Year 2",
    email: "",
    password: "",
  };
  assert.equal(athleteSchema.safeParse({ ...athlete, joinedAt: "2026-12-05" }).success, true);
  assert.equal(athleteSchema.safeParse({ ...athlete, joinedAt: "" }).success, false);
});
