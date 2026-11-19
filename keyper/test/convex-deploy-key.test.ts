import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { Keyper } from "../src/core.js";
import { KeyperError } from "../src/errors.js";
import type { SafeProcessOptions } from "../src/safe-process.js";
import type { AliasConfig, ConvexDeployKeyIssuer, InventoryEntry, KeyProvider, WriteOptions } from "../src/types.js";

const DEPLOYMENT = "tremendous-avocet-15";

interface Call { command: string; args: string[]; options?: SafeProcessOptions }

// Simulates `npx convex deployment token create|delete`. The create step
// writes the key into the --save-env file and also echoes it to stdout, to
// prove that captured process output never reaches Keyper's results.
function convexStub(keyDeployment = DEPLOYMENT) {
  const secret = randomBytes(32).toString("base64url");
  const key = `prod:${keyDeployment}|${secret}`;
  const calls: Call[] = [];
  const observed: { savePath?: string; fileMode?: number; dirMode?: number } = {};
  const runner = async (command: string, args: readonly string[], options?: SafeProcessOptions) => {
    calls.push({ command, args: [...args], ...(options ? { options } : {}) });
    const operation = args[4];
    if (operation === "create") {
      const path = args[args.indexOf("--save-env") + 1]!;
      observed.savePath = path;
      observed.fileMode = (await stat(path)).mode & 0o777;
      observed.dirMode = (await stat(dirname(path))).mode & 0o777;
      await writeFile(path, `# Deployment key\nCONVEX_DEPLOY_KEY="${key}"\n`);
      return Buffer.from(`Saved deploy key ${key}\n`);
    }
    if (operation === "delete") return Buffer.from("Deleted\n");
    throw new Error("unexpected convex operation");
  };
  return { key, secret, calls, observed, runner };
}

class Destination implements KeyProvider {
  readonly values = new Map<string, Buffer>();
  readonly failWrites = new Set<string>();
  constructor(readonly kind: AliasConfig["provider"], private readonly writeOnly: boolean) {}
  async list(): Promise<InventoryEntry[]> {
    return [...this.values.keys()].map((name) => ({ name, portability: this.writeOnly ? "locked" : "portable" }));
  }
  async read(name: string): Promise<Buffer> {
    if (this.writeOnly) throw new KeyperError("SOURCE_WRITE_ONLY");
    const value = this.values.get(name);
    if (!value) throw new KeyperError("SOURCE_MISSING");
    return Buffer.from(value);
  }
  async write(name: string, value: Buffer, options: WriteOptions) {
    if (this.failWrites.has(name)) throw new KeyperError("PROVIDER_FAILED");
    if (this.values.has(name) && !options.overwrite) throw new KeyperError("DESTINATION_EXISTS");
    this.values.set(name, Buffer.from(value));
    return this.writeOnly ? { verifiable: false, confirmed: true } : { verifiable: true };
  }
  async remove(name: string): Promise<void> { this.values.delete(name); }
  async doctor(): Promise<void> {}
}

function fixture(stub: ReturnType<typeof convexStub>) {
  const githubConfig: AliasConfig = { provider: "github", repo: "owner/repo", environment: "production-backup" };
  const localConfig: AliasConfig = { provider: "local", path: "/unused" };
  const github = new Destination("github", true);
  const local = new Destination("local", false);
  const providers = new Map<AliasConfig, Destination>([[githubConfig, github], [localConfig, local]]);
  const issuer: ConvexDeployKeyIssuer = {
    provider: "convex-deploy-key",
    deployment: DEPLOYMENT,
    deploymentType: "prod",
    tokenName: "github-production-backup",
    cwd: "/projects/app",
    targets: [{ alias: "github", name: "BACKUP_CONVEX_DEPLOY_KEY" }]
  };
  const keyper = new Keyper(
    { version: 1, aliases: { github: githubConfig, local: localConfig }, issuers: { backup: issuer } },
    (config) => providers.get(config)!,
    undefined,
    stub.runner
  );
  return { keyper, github, local };
}

function allArgs(stub: ReturnType<typeof convexStub>): string[] {
  return stub.calls.flatMap((call) => call.args);
}

describe("Convex deploy-key issuer", () => {
  it("captures the key from a private --save-env file, fans it out to configured targets, and shreds the file", async () => {
    const stub = convexStub();
    const { keyper, github } = fixture(stub);
    const destinations = keyper.issueDestinations("backup", []);
    const result = await keyper.issue("backup", destinations);
    expect(result).toEqual({ ok: true, destinations: [{ alias: "github", name: "BACKUP_CONVEX_DEPLOY_KEY", status: "confirmed" }] });
    expect(github.values.get("BACKUP_CONVEX_DEPLOY_KEY")?.toString()).toBe(stub.key);
    const create = stub.calls[0]!;
    expect(create.command).toBe("npx");
    expect(create.args).toEqual([
      "--no-install", "convex", "deployment", "token", "create", "github-production-backup",
      "--deployment", DEPLOYMENT, "--save-env", stub.observed.savePath
    ]);
    expect(create.options?.cwd).toBe("/projects/app");
    expect(stub.observed.fileMode).toBe(0o600);
    expect(stub.observed.dirMode).toBe(0o700);
    expect(existsSync(stub.observed.savePath!)).toBe(false);
    expect(existsSync(dirname(stub.observed.savePath!))).toBe(false);
    expect(stub.calls).toHaveLength(1);
    expect(allArgs(stub).some((arg) => arg.includes(stub.secret))).toBe(false);
    expect(JSON.stringify(result).includes(stub.secret)).toBe(false);
  });

  it("fans out to every --to destination in addition to GitHub", async () => {
    const stub = convexStub();
    const { keyper, github, local } = fixture(stub);
    const result = await keyper.issue("backup", [
      { output: "CONVEX_DEPLOY_KEY", alias: "github", name: "BACKUP_CONVEX_DEPLOY_KEY" },
      { output: "CONVEX_DEPLOY_KEY", alias: "local", name: "CONVEX_DEPLOY_KEY" }
    ]);
    expect(result.destinations.map((entry) => entry.status)).toEqual(["confirmed", "verified"]);
    expect(github.values.get("BACKUP_CONVEX_DEPLOY_KEY")?.toString()).toBe(stub.key);
    expect(local.values.get("CONVEX_DEPLOY_KEY")?.toString()).toBe(stub.key);
  });

  it("refuses a key whose prefix names another deployment, writes nothing, and revokes it by name", async () => {
    const stub = convexStub("other-deployment-99");
    const { keyper, github } = fixture(stub);
    const error = await keyper.issue("backup", keyper.issueDestinations("backup", [])).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "ISSUER_DEPLOYMENT_MISMATCH" });
    expect(String(error)).toContain("The new key was revoked.");
    expect(String(error).includes(stub.secret)).toBe(false);
    expect(String(error).includes("other-deployment-99")).toBe(false);
    expect(github.values.size).toBe(0);
    expect(stub.calls.map((call) => call.args[4])).toEqual(["create", "delete"]);
    // Revocation targets the deployment the key names, never a same-named key on the configured one.
    expect(stub.calls[1]!.args).toEqual([
      "--no-install", "convex", "deployment", "token", "delete", "github-production-backup", "--deployment", "other-deployment-99"
    ]);
    expect(existsSync(stub.observed.savePath!)).toBe(false);
  });

  it("revokes the key and rolls back completed writes when fan-out fails", async () => {
    const stub = convexStub();
    const { keyper, github, local } = fixture(stub);
    local.failWrites.add("CONVEX_DEPLOY_KEY");
    const result = await keyper.issue("backup", [
      { output: "CONVEX_DEPLOY_KEY", alias: "github", name: "BACKUP_CONVEX_DEPLOY_KEY" },
      { output: "CONVEX_DEPLOY_KEY", alias: "local", name: "CONVEX_DEPLOY_KEY" }
    ]);
    expect(result.ok).toBe(false);
    expect(result.revocation).toBe("revoked");
    expect(result.destinations).toEqual([
      { alias: "github", name: "BACKUP_CONVEX_DEPLOY_KEY", status: "rolled-back" },
      { alias: "local", name: "CONVEX_DEPLOY_KEY", status: "failed" }
    ]);
    expect(github.values.size).toBe(0);
    expect(stub.calls.map((call) => call.args[4])).toEqual(["create", "delete"]);
    expect(allArgs(stub).some((arg) => arg.includes(stub.secret))).toBe(false);
    expect(existsSync(stub.observed.savePath!)).toBe(false);
  });

  it("revokes a key saved by a create command that then failed, but never one it did not create", async () => {
    const savedThenFailed = convexStub();
    const runner = async (command: string, args: readonly string[], options?: SafeProcessOptions) => {
      const output = await savedThenFailed.runner(command, args, options);
      if (args[4] === "create") throw new KeyperError("PROVIDER_FAILED");
      return output;
    };
    const first = fixture({ ...savedThenFailed, runner });
    await expect(first.keyper.issue("backup", first.keyper.issueDestinations("backup", []))).rejects.toMatchObject({ code: "PROVIDER_FAILED" });
    expect(savedThenFailed.calls.map((call) => call.args[4])).toEqual(["create", "delete"]);
    expect(existsSync(savedThenFailed.observed.savePath!)).toBe(false);

    const duplicate = convexStub();
    const duplicateRunner = async (command: string, args: readonly string[], options?: SafeProcessOptions) => {
      duplicate.calls.push({ command, args: [...args] });
      const stderr = Buffer.from("Error: a deploy key with this name already exists");
      throw new KeyperError(options?.classifyFailure?.(stderr, Buffer.alloc(0)) ?? "PROVIDER_FAILED");
    };
    const second = fixture({ ...duplicate, runner: duplicateRunner });
    await expect(second.keyper.issue("backup", second.keyper.issueDestinations("backup", []))).rejects.toMatchObject({ code: "ISSUER_EXISTS" });
    expect(duplicate.calls.map((call) => call.args[4])).toEqual(["create"]);
  });

  it("reports a failed revocation after a failed fan-out", async () => {
    const stub = convexStub();
    const failingRunner = async (command: string, args: readonly string[], options?: SafeProcessOptions) => {
      if (args[4] === "delete") throw new KeyperError("PROVIDER_FAILED");
      return await stub.runner(command, args, options);
    };
    const { keyper, local } = fixture({ ...stub, runner: failingRunner });
    local.failWrites.add("CONVEX_DEPLOY_KEY");
    const result = await keyper.issue("backup", [{ output: "CONVEX_DEPLOY_KEY", alias: "local", name: "CONVEX_DEPLOY_KEY" }]);
    expect(result).toMatchObject({ ok: false, revocation: "revoke-failed" });
  });

  it("checks destinations before creating a key", async () => {
    const stub = convexStub();
    const { keyper, github } = fixture(stub);
    github.values.set("BACKUP_CONVEX_DEPLOY_KEY", Buffer.from("existing"));
    await expect(keyper.issue("backup", keyper.issueDestinations("backup", []))).rejects.toMatchObject({ code: "DESTINATION_EXISTS" });
    expect(stub.calls).toHaveLength(0);
  });
});

const directories: string[] = [];
afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

describe("Convex deploy-key issuer configuration", () => {
  async function load(issuer: Record<string, unknown>) {
    const directory = await mkdtemp(join(tmpdir(), "keyper-convex-issuer-"));
    directories.push(directory);
    const path = join(directory, ".keyper.json");
    await writeFile(path, JSON.stringify({
      version: 1,
      aliases: { "github-production-backup": { provider: "github", repo: "owner/repo", environment: "production-backup" } },
      issuers: { backup: issuer }
    }));
    return { directory, loaded: loadConfig(path) };
  }

  it("parses explicit deployment and token name fields and resolves cwd to the config directory", async () => {
    const { directory, loaded } = await load({
      provider: "convex-deploy-key",
      deployment: DEPLOYMENT,
      tokenName: "github-production-backup",
      targets: ["github-production-backup:BACKUP_CONVEX_DEPLOY_KEY"]
    });
    expect((await loaded).config.issuers?.backup).toEqual({
      provider: "convex-deploy-key",
      deployment: DEPLOYMENT,
      deploymentType: "prod",
      tokenName: "github-production-backup",
      cwd: directory,
      targets: [{ alias: "github-production-backup", name: "BACKUP_CONVEX_DEPLOY_KEY" }]
    });
  });

  it.each([
    [{ deployment: "prod", tokenName: "ok" }],
    [{ deployment: DEPLOYMENT }],
    [{ deployment: DEPLOYMENT, tokenName: "--deployment" }],
    [{ deployment: DEPLOYMENT, tokenName: "ok", targets: ["missing-alias:NAME"] }]
  ])("rejects an issuer without a usable deployment name, token name, or target alias: %j", async (fields) => {
    const { loaded } = await load({ provider: "convex-deploy-key", ...fields });
    await expect(loaded).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });
});
