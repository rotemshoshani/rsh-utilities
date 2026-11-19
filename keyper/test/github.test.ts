import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Keyper } from "../src/core.js";
import { KeyperError } from "../src/errors.js";
import { GitHubProvider } from "../src/providers/github.js";
import type { SafeProcessOptions } from "../src/safe-process.js";
import type { AliasConfig, InventoryEntry, KeyProvider, WriteOptions } from "../src/types.js";

interface Call { args: string[]; input?: Buffer; options?: SafeProcessOptions }

// Simulates `gh secret` with an in-memory store of names and update times.
function ghStub(options: { staleWrites?: boolean; failure?: string } = {}) {
  const secrets = new Map<string, { value: Buffer; updatedAt: string }>();
  const calls: Call[] = [];
  const runner = async (_command: string, args: readonly string[], runOptions: SafeProcessOptions = {}) => {
    calls.push({ args: [...args], ...(runOptions.input ? { input: runOptions.input } : {}), options: runOptions });
    if (options.failure) {
      const stderr = Buffer.from(options.failure);
      throw new KeyperError(runOptions.classifyFailure?.(stderr, Buffer.alloc(0)) ?? "PROVIDER_FAILED");
    }
    const [, operation, name] = args;
    if (operation === "list") {
      return Buffer.from(JSON.stringify([...secrets].map(([key, entry]) => ({ name: key, updatedAt: entry.updatedAt }))));
    }
    if (operation === "set") {
      secrets.set(name!, {
        value: Buffer.from(runOptions.input ?? Buffer.alloc(0)),
        updatedAt: options.staleWrites ? "2020-01-01T00:00:00Z" : new Date().toISOString()
      });
      return Buffer.from("✓ Set Actions secret\n");
    }
    if (operation === "delete") {
      secrets.delete(name!);
      return Buffer.alloc(0);
    }
    throw new Error("unexpected gh operation");
  };
  return { secrets, calls, runner };
}

const alias = { provider: "github" as const, repo: "owner/repo", environment: "production-backup" };

describe("GitHub Actions secrets provider", () => {
  it("lists names only, scoped to the repository and environment", async () => {
    const stub = ghStub();
    stub.secrets.set("BACKUP_KEY", { value: Buffer.from("x"), updatedAt: "2026-01-01T00:00:00Z" });
    const provider = new GitHubProvider(alias, stub.runner);
    expect(await provider.list()).toEqual([{ name: "BACKUP_KEY", portability: "locked" }]);
    expect(stub.calls[0]!.args).toEqual(["secret", "list", "--repo", "owner/repo", "--env", "production-backup", "--json", "name,updatedAt"]);
  });

  it("sends the value only on stdin, clears it, and confirms the write by name and timestamp", async () => {
    const stub = ghStub();
    const provider = new GitHubProvider(alias, stub.runner);
    const secret = randomBytes(32).toString("base64url");
    const value = Buffer.from(secret);
    expect(await provider.write("BACKUP_KEY", value, { overwrite: false, sensitive: false })).toEqual({ verifiable: false, confirmed: true });
    const set = stub.calls.find((call) => call.args[1] === "set")!;
    expect(set.args).toEqual(["secret", "set", "BACKUP_KEY", "--repo", "owner/repo", "--env", "production-backup"]);
    expect(stub.calls.every((call) => call.args.every((arg) => !arg.includes(secret)))).toBe(true);
    expect(set.options?.env?.GH_PROMPT_DISABLED).toBe("1");
    expect(set.input?.every((byte) => byte === 0)).toBe(true);
    expect(stub.secrets.get("BACKUP_KEY")!.value.toString()).toBe(secret);
    expect(value.toString()).toBe(secret);
  });

  it("fails when the update timestamp does not confirm the write", async () => {
    const stub = ghStub({ staleWrites: true });
    const provider = new GitHubProvider(alias, stub.runner);
    await expect(provider.write("BACKUP_KEY", Buffer.from("value"), { overwrite: false, sensitive: false }))
      .rejects.toMatchObject({ code: "WRITE_UNCONFIRMED" });
  });

  it("refuses existing names without --overwrite and values gh would alter", async () => {
    const stub = ghStub();
    stub.secrets.set("BACKUP_KEY", { value: Buffer.from("x"), updatedAt: "2026-01-01T00:00:00Z" });
    const provider = new GitHubProvider(alias, stub.runner);
    await expect(provider.write("BACKUP_KEY", Buffer.from("v"), { overwrite: false, sensitive: false }))
      .rejects.toMatchObject({ code: "DESTINATION_EXISTS" });
    await expect(provider.write("OTHER", Buffer.from("line\n"), { overwrite: false, sensitive: false }))
      .rejects.toMatchObject({ code: "VALUE_UNSUPPORTED" });
    expect(stub.calls.some((call) => call.args[1] === "set")).toBe(false);
  });

  it("cannot be read", async () => {
    const provider = new GitHubProvider(alias, ghStub().runner);
    await expect(provider.read()).rejects.toMatchObject({ code: "SOURCE_WRITE_ONLY" });
  });

  it("deletes and confirms absence", async () => {
    const stub = ghStub();
    stub.secrets.set("BACKUP_KEY", { value: Buffer.from("x"), updatedAt: "2026-01-01T00:00:00Z" });
    const provider = new GitHubProvider(alias, stub.runner);
    await provider.remove("BACKUP_KEY");
    expect(stub.secrets.has("BACKUP_KEY")).toBe(false);
    expect(stub.calls.some((call) => call.args.join(" ") === "secret delete BACKUP_KEY --repo owner/repo --env production-backup")).toBe(true);
  });

  it.each([
    ["HTTP 403: Resource not accessible by integration", "PROVIDER_AUTH"],
    ["HTTP 404: Not Found", "PROVIDER_SCOPE"],
    ["transport failure", "PROVIDER_FAILED"]
  ])("sanitizes gh errors on %s", async (message, code) => {
    const canary = randomBytes(16).toString("hex");
    const provider = new GitHubProvider(alias, ghStub({ failure: `${message} ${canary}` }).runner);
    const error = await provider.list().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code });
    expect(String(error).includes(canary)).toBe(false);
  });
});

class MemoryProvider implements KeyProvider {
  readonly values = new Map<string, Buffer>();
  reads = 0;
  writes = 0;
  constructor(readonly kind: AliasConfig["provider"], private readonly writeOnly = false) {}
  async list(): Promise<InventoryEntry[]> {
    return [...this.values.keys()].map((name) => ({ name, portability: this.writeOnly ? "locked" : "portable" }));
  }
  async read(name: string): Promise<Buffer> {
    this.reads += 1;
    if (this.writeOnly) throw new KeyperError("SOURCE_WRITE_ONLY");
    const value = this.values.get(name);
    if (!value) throw new KeyperError("SOURCE_MISSING");
    return Buffer.from(value);
  }
  async write(name: string, value: Buffer, options: WriteOptions) {
    this.writes += 1;
    if (this.values.has(name) && !options.overwrite) throw new KeyperError("DESTINATION_EXISTS");
    this.values.set(name, Buffer.from(value));
    return this.writeOnly ? { verifiable: false, confirmed: true } : { verifiable: true };
  }
  async remove(name: string): Promise<void> { this.values.delete(name); }
  async doctor(): Promise<void> {}
}

function coreFixture() {
  const localConfig: AliasConfig = { provider: "local", path: "/unused" };
  const githubConfig: AliasConfig = { provider: "github", repo: "owner/repo", environment: "production-backup" };
  const local = new MemoryProvider("local");
  const github = new MemoryProvider("github", true);
  local.values.set("API_KEY", Buffer.from(randomBytes(16).toString("hex")));
  github.values.set("API_KEY", Buffer.from("unreadable"));
  const providers = new Map<AliasConfig, MemoryProvider>([[localConfig, local], [githubConfig, github]]);
  const keyper = new Keyper(
    {
      version: 1,
      aliases: { local: localConfig, gh: githubConfig },
      tools: { tool: { command: ["fixture"], env: { API_KEY: { alias: "gh", name: "API_KEY" } }, cwd: "/", timeoutSeconds: 1, maxOutputBytes: 1024 } }
    },
    (config) => providers.get(config)!
  );
  return { keyper, local, github };
}

describe("write-only aliases in core operations", () => {
  it("refuses a GitHub alias as a copy, copy-many, move, compose, or tool source before touching any provider", async () => {
    const { keyper, local, github } = coreFixture();
    await expect(keyper.copy({ name: "API_KEY", from: "gh", to: "local", toName: "COPIED", overwrite: false, sensitive: false }))
      .rejects.toMatchObject({ code: "SOURCE_WRITE_ONLY" });
    await expect(keyper.copyMany({ name: "API_KEY", from: "gh", destinations: [{ alias: "local", name: "COPIED" }], overwrite: false }))
      .rejects.toMatchObject({ code: "SOURCE_WRITE_ONLY" });
    await expect(keyper.move({
      name: "API_KEY", from: "gh", to: "local", toName: "COPIED", overwrite: false, sensitive: false,
      confirmDeleteSource: "API_KEY", acceptUnverifiedSourceDeletion: true
    })).rejects.toMatchObject({ code: "SOURCE_WRITE_ONLY" });
    await expect(keyper.compose("JOINED", [{ alias: "gh", name: "API_KEY" }], "csv", [{ alias: "local" }], false))
      .rejects.toMatchObject({ code: "SOURCE_WRITE_ONLY" });
    await expect(keyper.run("tool", [])).rejects.toMatchObject({ code: "SOURCE_WRITE_ONLY" });
    expect(github.reads + local.writes + github.writes).toBe(0);
  });

  it("reports compare and audit as unsupported rather than different", async () => {
    const { keyper, github } = coreFixture();
    expect(await keyper.compare("API_KEY", "local", "gh")).toBe("unsupported");
    expect(await keyper.compare("API_KEY", "gh", "local")).toBe("unsupported");
    expect(await keyper.audit([{ alias: "local", name: "API_KEY" }, { alias: "gh", name: "API_KEY" }])).toBe("unsupported");
    expect(github.reads).toBe(0);
  });

  it("writes into a GitHub alias as a confirmed destination", async () => {
    const { keyper, github } = coreFixture();
    expect(await keyper.copy({ name: "API_KEY", from: "local", to: "gh", toName: "NEW_KEY", overwrite: false, sensitive: false }))
      .toEqual({ verified: false, status: "confirmed", destinationName: "NEW_KEY" });
    const fanout = await keyper.copyMany({ name: "API_KEY", from: "local", destinations: [{ alias: "gh", name: "FANNED" }], overwrite: false });
    expect(fanout).toEqual({ ok: true, destinations: [{ alias: "gh", name: "FANNED", status: "confirmed" }] });
    expect(github.reads).toBe(0);
  });

  it("requires acknowledgement before deleting a source moved into GitHub", async () => {
    const { keyper, github } = coreFixture();
    await expect(keyper.move({
      name: "API_KEY", from: "local", to: "gh", toName: "MOVED", overwrite: false, sensitive: false,
      confirmDeleteSource: "API_KEY", acceptUnverifiedSourceDeletion: false
    })).rejects.toMatchObject({ code: "UNVERIFIED_DELETE_REQUIRES_ACK" });
    expect(github.writes).toBe(0);
  });
});

const temporaryDirectories: string[] = [];
afterEach(async () => {
  while (temporaryDirectories.length) await rm(temporaryDirectories.pop()!, { recursive: true, force: true });
});

async function cli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, [resolve("dist/cli.js"), ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolveResult({ code, stdout, stderr }));
    child.stdin.end();
  });
}

describe("CLI refusals for write-only aliases", () => {
  it("rejects GitHub sources clearly and reports compare as unsupported without calling gh", async () => {
    const directory = await mkdtemp(join(tmpdir(), "keyper-github-cli-"));
    temporaryDirectories.push(directory);
    const config = join(directory, "keyper.json");
    await writeFile(join(directory, "local.env"), "", { mode: 0o600 });
    await writeFile(config, JSON.stringify({
      version: 1,
      aliases: {
        local: { provider: "local", path: "local.env" },
        backup: { provider: "github", repo: "owner/repo", environment: "production-backup" }
      }
    }));
    const copy = await cli(["copy", "API_KEY", "--from", "backup", "--to", "local", "--config", config]);
    expect(copy.code).toBe(5);
    expect(copy.stderr).toContain("error SOURCE_WRITE_ONLY");
    expect(copy.stderr).toContain("Alias backup cannot be read.");
    const plan = await cli(["plan", "copy-many", "API_KEY", "--from", "backup", "--to", "local", "--config", config]);
    expect(plan.code).toBe(5);
    expect(plan.stderr).toContain("SOURCE_WRITE_ONLY");
    const compare = await cli(["compare", "API_KEY", "--between", "local", "backup", "--config", config]);
    expect(compare.stdout).toBe("compare\tlocal\tAPI_KEY\tbackup\tAPI_KEY\tunsupported\n");
    expect(compare.code).toBe(4);
    const plannedWrite = await cli(["plan", "put", "API_KEY", "--stdin", "--to", "backup:BACKUP_KEY", "--config", config]);
    expect(plannedWrite.stdout).toBe("put-destination\tbackup\tBACKUP_KEY\n");
  });

  it("rejects invalid repository and environment names in configuration", async () => {
    const directory = await mkdtemp(join(tmpdir(), "keyper-github-config-"));
    temporaryDirectories.push(directory);
    const config = join(directory, "keyper.json");
    await writeFile(config, JSON.stringify({ version: 1, aliases: { backup: { provider: "github", repo: "owner/repo --env x" } } }));
    const result = await cli(["list", "--config", config]);
    expect(result.stderr).toContain("CONFIG_INVALID");
  });
});
