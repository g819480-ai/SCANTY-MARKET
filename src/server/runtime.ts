import { HttpScanner, NoopScanner } from "@/core/files";
import { PaystackGateway } from "@/core/gateway";
import { MemoryRateLimiter, requireSecret } from "@/core/security";
import { ConsoleMailer, ResendMailer, type Ctx } from "@/services/context";
import { createMongoStore, getMongo } from "./mongo";
import { LocalStorage, S3Storage } from "./storage";

declare global {
  // eslint-disable-next-line no-var
  var __scantyCtx: Promise<Ctx> | undefined;
  // eslint-disable-next-line no-var
  var __scantyLimiter: MemoryRateLimiter | undefined;
}

export const limiter = (globalThis.__scantyLimiter ??= new MemoryRateLimiter());
export const isProd = () => process.env.NODE_ENV === "production";

export interface ServiceStatus {
  database: boolean;
  payments: boolean;
  storage: boolean;
  email: boolean;
  malwareScanning: boolean;
  secrets: boolean;
  /** Orders can only be taken when every service a real sale depends on is configured. */
  readyForSales: boolean;
  missing: string[];
}

/** Which required services are configured (presence only — never reveals values). */
export function serviceStatus(): ServiceStatus {
  const e = process.env;
  const s3 = !!(e.S3_BUCKET && e.S3_ACCESS_KEY_ID && e.S3_SECRET_ACCESS_KEY);
  const status = {
    database: !!e.MONGODB_URI,
    payments: !!e.PAYSTACK_SECRET_KEY,
    storage: e.STORAGE_DRIVER === "local" ? !isProd() : s3,
    email: !!e.RESEND_API_KEY,
    malwareScanning: !!e.MALWARE_SCAN_URL,
    secrets: (e.SESSION_SECRET?.length ?? 0) >= 32 && (e.DOWNLOAD_TOKEN_SECRET?.length ?? 0) >= 32,
  };
  const missing: string[] = [];
  if (!status.database) missing.push("MONGODB_URI");
  if (!status.secrets) missing.push("SESSION_SECRET / DOWNLOAD_TOKEN_SECRET (32+ chars)");
  if (!status.payments) missing.push("PAYSTACK_SECRET_KEY");
  if (!status.storage) missing.push("S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY");
  if (!status.email) missing.push("RESEND_API_KEY");
  return { ...status, readyForSales: status.database && status.secrets && status.payments && status.storage && status.email, missing };
}

async function build(): Promise<Ctx> {
  const e = process.env;
  const { db } = await getMongo();
  const storage =
    e.STORAGE_DRIVER === "local"
      ? (() => {
          if (isProd()) throw new Error("STORAGE_DRIVER=local is not allowed in production (serverless disks are ephemeral)");
          return new LocalStorage(e.LOCAL_STORAGE_DIR || "./.private-storage");
        })()
      : new S3Storage({
          bucket: e.S3_BUCKET ?? "", region: e.S3_REGION || "auto", endpoint: e.S3_ENDPOINT || undefined,
          accessKeyId: e.S3_ACCESS_KEY_ID ?? "", secretAccessKey: e.S3_SECRET_ACCESS_KEY ?? "",
        });
  return {
    store: createMongoStore(db),
    gateway: e.PAYSTACK_SECRET_KEY ? new PaystackGateway(e.PAYSTACK_SECRET_KEY) : null,
    storage,
    scanner: e.MALWARE_SCAN_URL ? new HttpScanner(e.MALWARE_SCAN_URL, e.MALWARE_SCAN_TOKEN) : new NoopScanner(),
    mailer: e.RESEND_API_KEY ? new ResendMailer(e.RESEND_API_KEY, e.EMAIL_FROM || "SCANTY MARKET <no-reply@localhost>") : new ConsoleMailer(),
    config: {
      appUrl: (e.APP_URL || "http://localhost:3000").replace(/\/$/, ""),
      sessionSecret: requireSecret(e.SESSION_SECRET, "SESSION_SECRET"),
      downloadSecret: requireSecret(e.DOWNLOAD_TOKEN_SECRET, "DOWNLOAD_TOKEN_SECRET"),
      sessionTtlSeconds: 60 * 60 * 24 * 14,
      downloadTtlSeconds: 300,
    },
    now: () => new Date(),
  };
}

export function getCtx(): Promise<Ctx> {
  if (!globalThis.__scantyCtx) {
    globalThis.__scantyCtx = build().catch((err) => {
      globalThis.__scantyCtx = undefined; // allow retry after a transient failure
      throw err;
    });
  }
  return globalThis.__scantyCtx;
}
