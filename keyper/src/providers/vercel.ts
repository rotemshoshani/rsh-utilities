import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyperError } from "../errors.js";
import { runSafeProcess } from "../safe-process.js";
import type { ErrorCode } from "../errors.js";
import type { InventoryEntry, KeyProvider, VercelAlias, WriteOptions, WriteResult } from "../types.js";

const READ_HELPER = [
  "const n=process.argv[1];",
  "if(!Object.prototype.hasOwnProperty.call(process.env,n))process.exit(42);",
  "process.stdout.write(process.env[n]??'');"
].join("");

const contextDirectories = new Set<string>();
let cleanupRegistered = false;

interface VercelContext {
  orgId: string;
  projectId: string;
  authArgs: string[];
}

interface VercelInventoryEntry extends InventoryEntry {
  id?: string;
}

function registerContextCleanup(directory: string): void {
  contextDirectories.add(directory);
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  process.once("exit", () => {
    for (const path of contextDirectories) {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup; directories and credential files are owner-only.
      }
    }
  });
}

function classifyCliFailure(stderr: Buffer, stdout: Buffer): ErrorCode {
  // Inspect captured errors internally; never forward provider messages.
  const bytes = Buffer.concat([stderr, stdout]);
  try {
    const error = bytes.toString("utf8");
    if (/specified scope does not exist|scope-not-existent|project not found|could not find project/i.test(error)) return "PROVIDER_SCOPE";
    if (/\b(?:401|403)\b|unauthori[sz]ed|forbidden|not logged in|invalid token|token is not valid|vercel login/i.test(error)) return "PROVIDER_AUTH";
    if (/unknown or unexpected option|unknown option|invalid option/i.test(error)) return "PROVIDER_ARGUMENTS";
    return "PROVIDER_FAILED";
  } finally {
    bytes.fill(0);
  }
}

function extractEntries(value: unknown): VercelInventoryEntry[] {
  const candidates = Array.isArray(value)
    ? value
    : value && typeof value === "object"
      ? Object.values(value as Record<string, unknown>).find(Array.isArray) ?? []
      : [];
  const entries: VercelInventoryEntry[] = [];
  for (const candidate of candidates as unknown[]) {
    if (!candidate || typeof candidate !== "object") continue;
    const record = candidate as Record<string, unknown>;
    const name = typeof record.key === "string"
      ? record.key
      : typeof record.name === "string"
        ? record.name
        : undefined;
    if (!name) continue;
    const locked = record.sensitive === true || record.type === "sensitive";
    const id = typeof record.id === "string" ? record.id : undefined;
    entries.push({ name, portability: locked ? "locked" : "portable", ...(id ? { id } : {}) });
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name));
}

export class VercelProvider implements KeyProvider {
  readonly kind = "vercel" as const;
  private inventoryCache: VercelInventoryEntry[] | undefined;
  private contextPromise: Promise<VercelContext> | undefined;

  constructor(
    private readonly config: VercelAlias,
    private readonly processRunner: typeof runSafeProcess = runSafeProcess
  ) {}

  // Vercel commands run from the configuration directory, never from a
  // temporary link directory. Account selection that depends on the working
  // directory (CLI wrappers, direnv, mise) then matches what the user sees
  // when running `vercel` in that project. The project is targeted through
  // VERCEL_ORG_ID and VERCEL_PROJECT_ID instead of a .vercel link.
  private workingDirectory(): string {
    return this.config.cwd ?? process.cwd();
  }

  private baseEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, PWD: this.workingDirectory() };
    delete env.VERCEL_ORG_ID;
    delete env.VERCEL_PROJECT_ID;
    return env;
  }

  private async lookup(args: string[], authArgs: string[]): Promise<Record<string, unknown>> {
    const output = await this.processRunner("vercel", [...args, "--format", "json", "--non-interactive", "--no-color", ...authArgs], {
      cwd: this.workingDirectory(),
      env: this.baseEnv(),
      classifyFailure: classifyCliFailure
    });
    try {
      const parsed: unknown = JSON.parse(output.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("schema");
      return parsed as Record<string, unknown>;
    } catch {
      throw new KeyperError("PROVIDER_SCHEMA");
    } finally {
      output.fill(0);
    }
  }

  private async context(): Promise<VercelContext> {
    if (!this.contextPromise) {
      this.contextPromise = (async () => {
        // Let the CLI manage its own login and OAuth refresh. An explicit
        // token override stays in a private file, never a command argument.
        const token = process.env.VERCEL_TOKEN;
        let authArgs: string[] = [];
        if (token) {
          const directory = await mkdtemp(join(tmpdir(), "keyper-vercel-"));
          await chmod(directory, 0o700);
          registerContextCleanup(directory);
          const bytes = Buffer.from(JSON.stringify({ token }), "utf8");
          try {
            await writeFile(join(directory, "auth.json"), bytes, { mode: 0o600, flag: "wx" });
          } finally {
            bytes.fill(0);
          }
          authArgs = ["--global-config", directory];
        }
        const login = this.config.cwd ?? "the current directory";
        const teams = (await this.lookup(["teams", "list"], authArgs)).teams;
        if (!Array.isArray(teams)) throw new KeyperError("PROVIDER_SCHEMA");
        const team = teams.find((candidate: unknown) => {
          const record = candidate as Record<string, unknown> | null;
          if (!record || typeof record.id !== "string") return false;
          return this.config.scope
            ? record.slug === this.config.scope || record.id === this.config.scope
            : record.current === true;
        }) as { id: string; slug?: unknown } | undefined;
        if (!team) {
          throw new KeyperError("PROVIDER_SCOPE", this.config.scope
            ? `Scope ${this.config.scope} is not among the teams visible to the Vercel login used from ${login}; check which account that directory selects with \`vercel whoami\`.`
            : `No current Vercel team for the login used from ${login}; set "scope" on the alias.`);
        }
        const scopeArgs = ["--scope", typeof team.slug === "string" ? team.slug : team.id];
        let projectId: string | undefined;
        let next: string | undefined;
        for (let page = 0; page < 20 && !projectId; page += 1) {
          const result = await this.lookup([
            "project", "list", "--filter", this.config.project, ...scopeArgs, ...(next ? ["--next", next] : [])
          ], authArgs);
          if (!Array.isArray(result.projects)) throw new KeyperError("PROVIDER_SCHEMA");
          const match = result.projects.find((candidate: unknown) => {
            const record = candidate as Record<string, unknown> | null;
            return Boolean(record && typeof record.id === "string" &&
              (record.name === this.config.project || record.id === this.config.project));
          }) as { id: string } | undefined;
          projectId = match?.id;
          const pagination = result.pagination as Record<string, unknown> | undefined;
          next = typeof pagination?.next === "number" || typeof pagination?.next === "string" ? String(pagination.next) : undefined;
          if (!next) break;
        }
        if (!projectId) {
          throw new KeyperError("PROVIDER_SCOPE", `Project ${this.config.project} is not visible in Vercel scope ${scopeArgs[1]}.`);
        }
        return { orgId: team.id, projectId, authArgs };
      })();
      // A failed lookup must not poison later attempts in the same process.
      this.contextPromise.catch(() => { this.contextPromise = undefined; });
    }
    return await this.contextPromise;
  }

  private async contextOptions(): Promise<{ args: string[]; options: { cwd: string; env: NodeJS.ProcessEnv } }> {
    const context = await this.context();
    return {
      args: ["--non-interactive", "--no-color", ...context.authArgs],
      options: {
        cwd: this.workingDirectory(),
        env: { ...this.baseEnv(), VERCEL_ORG_ID: context.orgId, VERCEL_PROJECT_ID: context.projectId }
      }
    };
  }

  private async apiRequest(
    apiVersion: string,
    suffix: string,
    init: { method: "POST" | "PATCH" | "DELETE"; body?: Buffer }
  ): Promise<void> {
    const context = await this.context();
    const separator = suffix.includes("?") ? "&" : "?";
    const endpoint = `/${apiVersion}/projects/${encodeURIComponent(context.projectId)}/env${suffix}${separator}teamId=${encodeURIComponent(context.orgId)}`;
    const { args, options } = await this.contextOptions();
    const output = await this.processRunner("vercel", [
      "api", endpoint, "--method", init.method, "--silent",
      ...(init.body ? ["--input", "-"] : []),
      ...args
    ], {
      ...options,
      ...(init.body ? { input: init.body } : {}),
      classifyFailure: (stderr, stdout) => {
        // Inspect captured errors internally; never forward provider messages.
        const bytes = Buffer.concat([stderr, stdout]);
        try {
          const error = bytes.toString("utf8");
          if (/\b(?:401|403)\b|unauthori[sz]ed|forbidden|authentication|not logged in|invalid token/i.test(error)) return "PROVIDER_AUTH";
          if (/\b409\b|already exists/i.test(error)) return "DESTINATION_EXISTS";
          if (/\b(?:400|422)\b|bad request|unprocessable/i.test(error)) return "CONFIG_INVALID";
          return "PROVIDER_FAILED";
        } finally {
          bytes.fill(0);
        }
      }
    });
    output.fill(0);
  }

  private targetArgs(): string[] {
    return [this.config.environment, ...(this.config.gitBranch ? [this.config.gitBranch] : [])];
  }

  async list(): Promise<InventoryEntry[]> {
    if (this.inventoryCache) return this.inventoryCache.map(({ name, portability }) => ({ name, portability }));
    const { args, options } = await this.contextOptions();
    const output = await this.processRunner("vercel", [
      "env",
      "list",
      ...this.targetArgs(),
      "--format",
      "json",
      ...args
    ], { ...options, classifyFailure: classifyCliFailure });
    try {
      this.inventoryCache = extractEntries(JSON.parse(output.toString("utf8")));
      return this.inventoryCache.map(({ name, portability }) => ({ name, portability }));
    } catch {
      throw new KeyperError("PROVIDER_FAILED");
    } finally {
      output.fill(0);
    }
  }

  async read(name: string): Promise<Buffer> {
    await this.list();
    const entry = this.inventoryCache?.find((candidate) => candidate.name === name);
    if (!entry) throw new KeyperError("SOURCE_MISSING");
    if (entry.portability === "locked") throw new KeyperError("VALUE_LOCKED");
    const { args, options } = await this.contextOptions();
    return await this.processRunner("vercel", [
      "env",
      "run",
      "-e",
      this.config.environment,
      ...(this.config.gitBranch ? ["--git-branch", this.config.gitBranch] : []),
      ...args,
      "--",
      process.execPath,
      "-e",
      READ_HELPER,
      name
    ], { ...options, classifyFailure: classifyCliFailure });
  }

  async write(name: string, value: Buffer, options: WriteOptions): Promise<WriteResult> {
    if (options.sensitive && !["preview", "production"].includes(this.config.environment)) {
      throw new KeyperError("CONFIG_INVALID");
    }
    await this.list();
    const entry = this.inventoryCache?.find((candidate) => candidate.name === name);
    if (entry && !options.overwrite) throw new KeyperError("DESTINATION_EXISTS");
    if (entry?.portability === "locked" && !options.sensitive) {
      throw new KeyperError("DESTINATION_LOCKED");
    }
    const requestBody = Buffer.from(JSON.stringify({
      key: name,
      value: value.toString("utf8"),
      type: options.sensitive ? "sensitive" : "encrypted",
      target: [this.config.environment],
      ...(this.config.gitBranch ? { gitBranch: this.config.gitBranch } : {})
    }), "utf8");
    try {
      await this.apiRequest(
        "v10",
        entry ? "?upsert=true" : "",
        { method: "POST", body: requestBody }
      );
    } finally {
      requestBody.fill(0);
    }
    if (!entry) {
      this.inventoryCache = undefined;
      const refreshed = await this.list();
      if (!refreshed.some((candidate) => candidate.name === name)) {
        throw new KeyperError("PROVIDER_FAILED");
      }
    } else {
      const remaining = (this.inventoryCache ?? []).filter((candidate) => candidate.name !== name);
      remaining.push({
        name,
        portability: options.sensitive ? "locked" : "portable",
        ...(entry.id ? { id: entry.id } : {})
      });
      this.inventoryCache = remaining.sort((left, right) => left.name.localeCompare(right.name));
    }
    return { verifiable: !options.sensitive && entry?.portability !== "locked" };
  }

  async remove(name: string): Promise<void> {
    if (this.config.gitBranch) throw new KeyperError("CONFIG_INVALID");
    await this.list();
    const entry = this.inventoryCache?.find((candidate) => candidate.name === name);
    if (!entry) throw new KeyperError("SOURCE_MISSING");
    const { args, options } = await this.contextOptions();
    const output = await this.processRunner("vercel", [
      "env",
      "remove",
      name,
      ...this.targetArgs(),
      "--yes",
      ...args
    ], { ...options, classifyFailure: classifyCliFailure });
    output.fill(0);
    this.inventoryCache = (this.inventoryCache ?? []).filter((entry) => entry.name !== name);
  }

  async doctor(): Promise<void> {
    await this.list();
  }
}
