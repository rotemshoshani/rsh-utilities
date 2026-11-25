import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const interval = v.object({
  id: v.string(),
  name: v.string(),
  workSeconds: v.number(),
  restSeconds: v.number(),
  repeat: v.number(),
  reps: v.optional(v.string()),
});

export const workout = v.object({
  id: v.string(),
  name: v.string(),
  intervals: v.array(interval),
});

export default defineSchema({
  workouts: defineTable(workout).index("by_workout_id", ["id"]),
});
