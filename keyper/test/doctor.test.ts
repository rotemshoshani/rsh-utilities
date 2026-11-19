import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifySshFailure } from "../src/providers/ssh.js";

const directories: string[] = [];
afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

async function cli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, [resolve("dist/cli.js"), ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolveResult({ code, stdout, stderr }));
    child.stdin.end();
  });
}

describe("keyper doctor failure reasons", () => {
  it("prints a sanitized code and message for each failed alias", async () => {
    const directory = await mkdtemp(join(tmpdir(), "keyper-doctor-"));
    directories.push(directory);
    const emptyPath = join(directory, "bin");
    await writeFile(join(directory, "local.env"), "", { mode: 0o600 });
    const config = join(directory, "keyper.json");
    await writeFile(config, JSON.stringify({
      version: 1,
      aliases: {
        local: { provider: "local", path: "local.env" },
        hosted: { provider: "vercel", project: "app", environment: "production", scope: "team" },
        backup: { provider: "github", repo: "owner/repo" }
      }
    }));
    // No provider CLIs on PATH: each remote alias fails with a named reason.
    const env = { PATH: emptyPath, HOME: directory };
    const text = await cli(["doctor", "--config", config], env);
    expect(text.code).toBe(5);
    expect(text.stdout).toContain("hosted\tfailed\tPROVIDER_UNAVAILABLE\tA required provider command is unavailable.\n");
    expect(text.stdout).toContain("backup\tfailed\tPROVIDER_UNAVAILABLE\t");
    expect(text.stdout).toContain("local\tok\n");
    const json = JSON.parse((await cli(["doctor", "--json", "--config", config], env)).stdout);
    expect(json.aliases).toEqual({ backup: "failed", hosted: "failed", local: "ok" });
    expect(json.errors.hosted).toEqual({ code: "PROVIDER_UNAVAILABLE", message: "A required provider command is unavailable." });
    expect(json.errors.local).toBeUndefined();
  });
});

describe("SSH failure classification", () => {
  it.each([
    ["ssh: connect to host 127.0.0.1 port 2223: Connection refused", "PROVIDER_UNREACHABLE"],
    ["ssh: Could not resolve hostname example: Name or service not known", "PROVIDER_UNREACHABLE"],
    ["user@host: Permission denied (publickey).\nPermission denied (publickey).", "PROVIDER_AUTH"],
    // Remote program output is not the ssh client's diagnosis.
    ["Traceback: Connection refused by database", "PROVIDER_FAILED"]
  ])("classifies %s", (stderr, code) => {
    const buffer = Buffer.from(stderr);
    expect(classifySshFailure(buffer)).toBe(code);
    expect(buffer.every((byte) => byte === 0)).toBe(true);
  });
});
