import { ConvexError, v } from "convex/values";
import type { Infer } from "convex/values";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { workout } from "./schema";

type Workout = Infer<typeof workout>;

function authorize(token: string) {
  const expected = process.env.WORKOUT_API_TOKEN;
  if (!expected || token.length !== expected.length) throw new ConvexError("Unauthorized");
  let difference = 0;
  for (let i = 0; i < expected.length; i++) {
    difference |= expected.charCodeAt(i) ^ token.charCodeAt(i);
  }
  if (difference) throw new ConvexError("Unauthorized");
}

function findWorkout(ctx: QueryCtx | MutationCtx, id: string) {
  return ctx.db.query("workouts").withIndex("by_workout_id", (q) => q.eq("id", id)).unique();
}

async function listWorkouts(ctx: QueryCtx) {
  const rows = await ctx.db.query("workouts").collect();
  return rows.map(({ id, name, intervals }) => ({ id, name, intervals }));
}

function validText(value: string, max: number) {
  return value.trim().length > 0 && value.length <= max;
}

function validInteger(value: number, min: number, max: number) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

async function storeWorkout(ctx: MutationCtx, value: Workout) {
  if (!validText(value.id, 120) || !validText(value.name, 120) ||
      value.intervals.length < 1 || value.intervals.length > 100) {
    throw new ConvexError("A workout needs an ID, a name and 1 to 100 steps.");
  }
  const stepIds = new Set<string>();
  for (const step of value.intervals) {
    const validWork = step.reps === undefined
      ? validInteger(step.workSeconds, 1, 359999)
      : step.workSeconds === 0 && validText(step.reps, 80);
    if (!validText(step.id, 120) || stepIds.has(step.id) || !validText(step.name, 120) ||
        !validWork || !validInteger(step.restSeconds, 0, 359999) || !validInteger(step.repeat, 1, 99)) {
      throw new ConvexError("Each step needs a unique ID, a name and a valid duration or rep target.");
    }
    stepIds.add(step.id);
  }
  const existing = await findWorkout(ctx, value.id);
  if (existing) await ctx.db.replace(existing._id, value);
  else await ctx.db.insert("workouts", value);
  return value;
}

async function removeWorkout(ctx: MutationCtx, id: string) {
  const existing = await findWorkout(ctx, id);
  if (existing) await ctx.db.delete(existing._id);
}

export const list = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    authorize(token);
    return listWorkouts(ctx);
  },
});

export const save = mutation({
  args: { token: v.string(), workout },
  handler: async (ctx, { token, workout: value }) => {
    authorize(token);
    return storeWorkout(ctx, value);
  },
});

export const remove = mutation({
  args: { token: v.string(), id: v.string() },
  handler: async (ctx, { token, id }) => {
    authorize(token);
    await removeWorkout(ctx, id);
    return null;
  },
});

export const listInternal = internalQuery({ args: {}, handler: listWorkouts });

export const upsert = internalMutation({
  args: { workout },
  handler: (ctx, { workout: value }) => storeWorkout(ctx, value),
});

export const importBatch = internalMutation({
  args: { workouts: v.array(workout) },
  handler: async (ctx, { workouts }) => {
    for (const value of workouts) await storeWorkout(ctx, value);
    return { imported: workouts.length };
  },
});
