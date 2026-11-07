# ThinkPad modes

## Live status

Server Mode.sh opens the live dashboard in tmux when run from an interactive
terminal. Open it independently with `~/"ThinkPad Modes/Live Status.sh"`.
It reuses the `thinkpad-status` tmux session. Press Ctrl+b then d to detach,
or q to close the view; neither stops services. Arrow keys scroll small screens.
From another computer, use:

```sh
ssh -t rshoshani@thinkpad.tail909cbd.ts.net python3 /home/rshoshani/projects/rsh-utilities/thinkpad-modes/dashboard.py --tmux
```

The dashboard refreshes local systemd state, archive heartbeat, memory, swap,
disk, load, temperature, battery and AC power every five seconds. It does not
query provider APIs or read report bodies or logs. Scheduled jobs now record
private, bounded metadata summaries (timestamps and outcome counts), including
failures. Latest results are shown; the last 20 summaries are retained under
`~/.local/state/thinkpad-modes/`. Earlier runs cannot be reconstructed. A mail
job's success means its process completed, not that a recipient read the mail.

## Web status (read-only)

`web.py` serves the same dashboard as an auto-refreshing page on
`127.0.0.1:8787` only, via the `thinkpad-web-status.service` user unit.
Tailscale publishes it to the tailnet over HTTPS:

```sh
systemctl --user enable --now thinkpad-web-status.service
tailscale serve --bg 8787    # https://thinkpad.<tailnet>.ts.net/
```

It answers GET/HEAD for `/` only. It has no buttons, forms or actions, and
requests never choose a command. Requests whose Host is not loopback or a
`*.ts.net` name are refused. Control stays over SSH.

## Adding a service

Each monitored subject is one file in `subjects/` (for example `meniv.py`,
`spend.py`). The dashboard and web page load every file there, so
**adding a service to the ThinkPad means adding or extending a subject file**:

```python
TITLE = 'SECTION NAME'      # section heading
ORDER = 30                  # position; Meniv is 10, spend tracker 20
UNITS = ['foo.timer', 'foo.service']   # systemd user units this subject owns

def collect():               # read bounded, non-secret health metadata
    ...                      # return any value; None if unavailable

def render(data, ctx, add):  # ctx: server, armed, units (systemd properties)
    add('  Foo  HEALTHY ...', 1)   # tones: 0 plain, 1 good, 2 warn, 3 bad
```

Good health means real liveness, not just "the unit exists": a heartbeat age,
the last run's result and time, staleness against the schedule, failure counts.
Read only metadata the service records for itself (status files, counters,
timestamps). Never read logs, report bodies, credential files or provider APIs,
and allowlist every field you display. Add tests in `test_dashboard.py`. A
subject that raises shows as unavailable without breaking other sections.

Units that no subject claims still appear under OTHER UNITS: every
`thinkpad-*` unit, plus names listed one per line in
`~/.config/thinkpad-modes/monitored-units`. That is a safety net, not
the intended end state.

## Mode controls

Run these as your normal user in a terminal. Sudo authentication is requested
only when system power settings need changing; repeated runs need no sudo.

```sh
~/"ThinkPad Modes/Server Mode.sh"
~/"ThinkPad Modes/Laptop Mode.sh"
```

Server mode keeps the machine awake, enables user-service persistence after
logout, and starts the error collector. After migration approval, the scheduled
worker runs at 04:00 and the morning report at 08:00, Israel time. No dev server
or Convex watcher is installed: fix worktrees use automated checks and record
browser acceptance steps for later integration/UAT on dev.

Laptop mode stops only these setup services, disables their boot target,
unmasks the four sleep/hibernate targets masked during setup, and restores the
original disabled linger setting. Installed tools and repositories remain.
Both mode switches refuse while a fix, report, or another mode switch is active.
Wait for the job to finish and run the script again; work is never force-killed.

Server mode persists across reboot, but disk encryption may require local
unlock first. Keep the laptop ventilated and connected to power in server mode.
Existing desktop power preferences are left untouched.

Timers do not catch up missed runs on entering server mode. The worker stops
claiming new bugs at 08:00; an already-running fix finishes normally. The morning
report waits if a fix is still active at 08:00. No automatic merge occurs.
Before a nightly run, the checkout must be on dev without tracked edits. It is
fast-forwarded to origin/dev; dependency changes trigger npm ci. Existing
untracked files remain. A divergence or tracked edit stops the run safely.

For status:

```sh
python3 ~/projects/rsh-utilities/thinkpad-modes/modes.py status
```

Schedules are initially held for migration testing. Only after the old PC's
nightly and mailer loops are stopped, arm future runs:

```sh
python3 ~/projects/rsh-utilities/thinkpad-modes/modes.py arm-schedules
```

This does not send mail or process a bug immediately. Raw process output is
discarded to avoid storing credentials or customer data in service journals.
The collector maintains its own protected error archive. Use the worker's
doctor command and systemd unit state for operational checks.

Development: `python3 -m unittest discover -s thinkpad-modes -p 'test_*.py'`.
