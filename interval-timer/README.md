# Interval Timer

Open [Interval Timer](https://rsh-interval-timer.vercel.app/) and sign in with a Vercel account that has project access. The timer saves templates in Convex.

Choose **Reps** when editing a step to enter a target such as `8–10 per side`. The timer displays the target until you press Next. Any rest countdown runs after you advance.

## Workout links

Every saved workout has its own link, `https://rsh-interval-timer.vercel.app/?workout=<id>`. Selecting a workout puts its link in the address bar. A new, imported, or CLI-written workout gets a link from its ID, and the link survives renames and edits. The bare address opens the first workout.

## CSV

Each row takes a work duration or a rep target. Work and rest accept seconds, `MM:SS`, or text such as `1m 30s`. The `reps` column is optional for timed workouts.

```csv
name,work,rest,repeat,reps
Pushups,,15,4,8–10
Squat hold,00:30,00:10,3,
```

## Write workouts from the Convex CLI

Run `npm ci` in this directory. Use a Convex login that can run internal mutations on the production deployment. The Convex CLI accepts the full workout as JSON.

```sh
npx convex run --deployment shoshani-rotem:rsh-interval-timer:production workouts:upsert '{
  "workout": {
    "id": "strength-a",
    "name": "Strength A",
    "intervals": [
      {"id":"pushups","name":"Pushups","workSeconds":0,"restSeconds":30,"repeat":3,"reps":"8–12"},
      {"id":"plank","name":"Plank","workSeconds":45,"restSeconds":15,"repeat":2}
    ]
  }
}'
```

Use a stable workout ID to replace that workout on a subsequent run. Each step needs an ID unique within the workout. Use zero work seconds for rep steps and omit `reps` for timed steps. Use `workouts:importBatch` with `{"workouts":[...]}` to write multiple workouts in one transaction. Reload the timer after a CLI write.

## Deploy

Run `npm ci` and `npm run check` here. Deploy backend changes to the explicitly selected production deployment:

```sh
(
  interval_target_file=$(mktemp) || exit 1
  trap 'rm -f -- "$interval_target_file"' EXIT
  printf '%s\n' 'CONVEX_DEPLOYMENT=prod:helpful-butterfly-968' > "$interval_target_file"
  npx convex deploy --env-file "$interval_target_file" --typecheck enable
)
```

Link and deploy the frontend from this directory:

```sh
vercel link --project rsh-interval-timer --scope rotem-shoshanis-projects
vercel deploy --prod
```

The Vercel project uses Vercel Authentication for All Deployments. The API route uses the server-side `CONVEX_URL` and `WORKOUT_API_TOKEN` variables. Set the matching token in Convex through the Keyper aliases in this directory.
