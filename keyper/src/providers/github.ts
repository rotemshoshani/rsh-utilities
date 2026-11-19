import { requireName } from "../config.js";
import { KeyperError, type ErrorCode } from "../errors.js";
import { runSafeProcess } from "../safe-process.js";
import type { GitHubAlias, InventoryEntry, KeyProvider, WriteOptions, WriteResult } from "../types.js";

// GitHub stamps updatedAt in whole seconds from its own clock. Allow for that
// rounding and modest local clock drift when confirming a write.
const CLOCK_SKEW_MS = 120_000;

interface SecretMetadata {
  name: string;
  updatedAt: number;
}

function classifyFailure(stderr: Buffer, stdout: Buffer): ErrorCode {
  // Inspect captured errors internally; never forward provider messages.
  const bytes = Buffer.concat([stderr, stdout]);
  try {
    const error = bytes.toString("utf8");
    if (/\b(?:401|403)\b|gh auth login|authentication|not logged in|bad credentials|must have admin rights|resource not accessible/i.test(error)) {
      return "PROVIDER_AUTH";
    }
    if (/\b404\b|not found|could not resolve to a repository|no such environment/i.test(error)) return "PROVIDER_SCOPE";
    return "PROVIDER_FAILED";
  } finally {
    bytes.fill(0);
  }
}

export class GitHubProvider implements KeyProvider {
  readonly kind = "github" as const;

  constructor(
    private readonly config: GitHubAlias,
    private readonly processRunner: typeof runSafeProcess = runSafeProcess
  ) {}

  private scopeArgs(): string[] {
    return ["--repo", this.config.repo, ...(this.config.environment ? ["--env", this.config.environment] : [])];
  }

  private async gh(args: string[], input?: Buffer): Promise<Buffer> {
    try {
      return await this.processRunner("gh", args, {
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
        timeoutMs: 60_000,
        classifyFailure,
        ...(input ? { input } : {})
      });
    } catch (error) {
      if (error instanceof KeyperError && error.code === "PROVIDER_SCOPE") {
        throw new KeyperError("PROVIDER_SCOPE", `Repository ${this.config.repo}${this.config.environment ? ` environment ${this.config.environment}` : ""} is not visible to the gh login.`);
      }
      throw error;
    }
  }

  private async metadata(): Promise<SecretMetadata[]> {
    const output = await this.gh(["secret", "list", ...this.scopeArgs(), "--json", "name,updatedAt"]);
    try {
      const parsed: unknown = JSON.parse(output.toString("utf8"));
      if (!Array.isArray(parsed)) throw new Error("schema");
      return parsed.map((entry: unknown) => {
        const record = entry as Record<string, unknown>;
        if (!record || typeof record.name !== "string" || typeof record.updatedAt !== "string") throw new Error("schema");
        const updatedAt = Date.parse(record.updatedAt);
        if (!Number.isFinite(updatedAt)) throw new Error("schema");
        return { name: requireName(record.name), updatedAt };
      }).sort((left, right) => left.name.localeCompare(right.name));
    } catch {
      throw new KeyperError("PROVIDER_SCHEMA");
    } finally {
      output.fill(0);
    }
  }

  async list(): Promise<InventoryEntry[]> {
    // Every GitHub secret is non-readable, so report it as locked.
    return (await this.metadata()).map(({ name }) => ({ name, portability: "locked" as const }));
  }

  async read(): Promise<Buffer> {
    throw new KeyperError("SOURCE_WRITE_ONLY");
  }

  async write(name: string, value: Buffer, options: WriteOptions): Promise<WriteResult> {
    if (options.sensitive) throw new KeyperError("CONFIG_INVALID");
    // `gh secret set` strips trailing CR and LF bytes from stdin. The value
    // cannot be read back, so refuse instead of storing different bytes.
    if (value.length === 0 || value[value.length - 1] === 0x0a || value[value.length - 1] === 0x0d) {
      throw new KeyperError("VALUE_UNSUPPORTED", "GitHub secrets cannot store an empty value or one ending in a line break.");
    }
    const prior = (await this.metadata()).find((entry) => entry.name === name);
    if (prior && !options.overwrite) throw new KeyperError("DESTINATION_EXISTS");
    const startedAt = Date.now();
    const input = Buffer.from(value);
    try {
      const output = await this.gh(["secret", "set", name, ...this.scopeArgs()], input);
      output.fill(0);
    } finally {
      input.fill(0);
    }
    const written = (await this.metadata()).find((entry) => entry.name === name);
    const fresh = written !== undefined &&
      written.updatedAt >= startedAt - CLOCK_SKEW_MS &&
      (prior === undefined || written.updatedAt > prior.updatedAt || prior.updatedAt >= startedAt - CLOCK_SKEW_MS);
    if (!fresh) throw new KeyperError("WRITE_UNCONFIRMED");
    return { verifiable: false, confirmed: true };
  }

  async remove(name: string): Promise<void> {
    if (!(await this.metadata()).some((entry) => entry.name === name)) throw new KeyperError("SOURCE_MISSING");
    const output = await this.gh(["secret", "delete", name, ...this.scopeArgs()]);
    output.fill(0);
    if ((await this.metadata()).some((entry) => entry.name === name)) throw new KeyperError("PROVIDER_FAILED");
  }

  async doctor(): Promise<void> {
    await this.metadata();
  }
}
