import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";
import { ConvexError } from "convex/values";

export async function GET() {
  return run((client, token) => client.query(anyApi.workouts.list, { token }));
}

export async function POST(request) {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return json({ error: "Send a JSON request." }, 415);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON." }, 400);
  }
  if (body?.action === "save" && body.workout && typeof body.workout === "object") {
    return run((client, token) =>
      client.mutation(anyApi.workouts.save, { token, workout: body.workout }));
  }
  if (body?.action === "delete" && typeof body.id === "string") {
    return run((client, token) => client.mutation(anyApi.workouts.remove, { token, id: body.id }));
  }
  return json({ error: "Invalid workout operation." }, 400);
}

async function run(operation) {
  const { CONVEX_URL, WORKOUT_API_TOKEN } = process.env;
  if (!CONVEX_URL || !WORKOUT_API_TOKEN) return json({ error: "Workout storage is unavailable." }, 503);

  try {
    const client = new ConvexHttpClient(CONVEX_URL, { logger: false });
    return json(await operation(client, WORKOUT_API_TOKEN));
  } catch (error) {
    if (error instanceof ConvexError && typeof error.data === "string" && error.data !== "Unauthorized") {
      return json({ error: error.data }, 400);
    }
    return json({ error: "Workout storage is unavailable. Try again." }, 502);
  }
}

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
