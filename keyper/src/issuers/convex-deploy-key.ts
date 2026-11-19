import { chmod, mkdtemp, open, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "dotenv";
import { KeyperError, type ErrorCode } from "../errors.js";
import { runSafeProcess } from "../safe-process.js";
import type { ConvexDeployKeyIssuer } from "../types.js";

const DEPLOY_KEY_NAME = "CONVEX_DEPLOY_KEY";
const ISSUE_TIMEOUT_MS = 120_000;

export interface IssuedDeployKey {
  value: Buffer;
  revoke(): Promise<void>;
}

function classifyFailure(stderr: Buffer, stdout: Buffer): ErrorCode {
  // Inspect captured errors internally; never forward provider messages.
  const bytes = Buffer.concat([stderr, stdout]);
  try {
    const error = bytes.toString("utf8");
    if (/already exists|duplicate/i.test(error)) return "ISSUER_EXISTS";
    if (/\b(?:401|403)\b|unauthori[sz]ed|forbidden|not logged in|convex login|access token/i.test(error)) return "PROVIDER_AUTH";
    if (/unknown option|unknown command|too many arguments/i.test(error)) return "PROVIDER_ARGUMENTS";
    if (/could not find|not found|does not exist/i.test(error)) return "PROVIDER_SCOPE";
    return "PROVIDER_FAILED";
  } finally {
    bytes.fill(0);
  }
}

// Overwrite the file's bytes before unlinking it, then remove the private directory.
async function shred(directory: string, path: string): Promise<void> {
  try {
    const size = (await stat(path)).size;
    const handle = await open(path, "r+");
    try {
      if (size > 0) await handle.write(Buffer.alloc(size), 0, size, 0);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await unlink(path);
  } catch {
    // The file may not exist when the CLI failed before writing it.
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function expectedDeployKeyPrefix(config: ConvexDeployKeyIssuer): string {
  return `${config.deploymentType}:${config.deployment}|`;
}

export async function issueConvexDeployKey(
  config: ConvexDeployKeyIssuer,
  processRunner: typeof runSafeProcess = runSafeProcess
): Promise<IssuedDeployKey> {
  const convex = (args: string[]) => processRunner("npx", ["--no-install", "convex", "deployment", "token", ...args], {
    ...(config.cwd ? { cwd: config.cwd } : {}),
    timeoutMs: ISSUE_TIMEOUT_MS,
    classifyFailure
  });
  // Revoke by the configured name, never by value, so the key stays out of argv.
  const revokeOn = async (deployment: string) => {
    const output = await convex(["delete", config.tokenName, "--deployment", deployment]);
    output.fill(0);
  };
  const revoke = () => revokeOn(config.deployment);

  const directory = await mkdtemp(join(tmpdir(), "keyper-convex-key-"));
  const path = join(directory, "deploy-key.env");
  let created = false;
  let value: Buffer | undefined;
  try {
    await chmod(directory, 0o700);
    await writeFile(path, "", { mode: 0o600, flag: "wx" });
    // --save-env writes the key to the private file instead of stdout. Any
    // output the CLI still prints is captured, cleared, and never forwarded.
    const output = await convex(["create", config.tokenName, "--deployment", config.deployment, "--save-env", path]);
    output.fill(0);
    created = true;

    const bytes = await readFile(path);
    try {
      const parsed = parse(bytes);
      const key = Object.hasOwn(parsed, DEPLOY_KEY_NAME) ? parsed[DEPLOY_KEY_NAME] : undefined;
      if (!key) throw new KeyperError("PROVIDER_SCHEMA");
      value = Buffer.from(key, "utf8");
    } finally {
      bytes.fill(0);
    }
  } catch (error) {
    // Revoke when a key exists: after a successful create, or when a failed
    // create still saved one. A failed create with an empty file (for example
    // a duplicate name) must not delete a pre-existing key of that name.
    const saved = created || await stat(path).then((info) => info.size > 0, () => false);
    if (saved) await revoke().catch(() => undefined);
    throw error instanceof KeyperError ? error : new KeyperError("PROVIDER_FAILED");
  } finally {
    await shred(directory, path);
  }

  // A deploy key names its deployment in a `type:name|` prefix. Check it
  // before the caller writes the key anywhere.
  const prefix = Buffer.from(expectedDeployKeyPrefix(config), "utf8");
  const matches = value.length > prefix.length && value.subarray(0, prefix.length).equals(prefix);
  prefix.fill(0);
  if (!matches) {
    // Revoke on the deployment the key actually names, so a key of the same
    // name on the configured deployment is never touched. The deployment name
    // in the prefix is not secret; the part after "|" never leaves memory.
    const separator = value.indexOf(0x7c);
    const header = separator > 0 ? value.subarray(0, separator).toString("utf8") : "";
    value.fill(0);
    const actual = /^(?:prod|dev|preview):([a-z]+-[a-z]+-[0-9]+)$/.exec(header)?.[1];
    const revoked = actual ? await revokeOn(actual).then(() => true, () => false) : false;
    throw new KeyperError(
      "ISSUER_DEPLOYMENT_MISMATCH",
      revoked ? "The new key was revoked." : "The new key could not be revoked; delete it in the Convex dashboard."
    );
  }
  return { value, revoke };
}
