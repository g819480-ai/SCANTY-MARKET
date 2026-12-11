import fs from "node:fs/promises";
import path from "node:path";
import type { PrivateStorage } from "@/core/files";

/** Development only. Files live outside `public/`, so they are never served by the web server directly. */
export class LocalStorage implements PrivateStorage {
  private root: string;
  constructor(dir: string) {
    this.root = path.resolve(dir);
  }
  private resolve(key: string) {
    const full = path.resolve(this.root, key);
    if (!full.startsWith(this.root + path.sep)) throw new Error("Invalid storage key"); // path traversal guard
    return full;
  }
  async put(key: string, bytes: Uint8Array) {
    const full = this.resolve(key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, bytes);
  }
  async get(key: string) {
    try {
      return new Uint8Array(await fs.readFile(this.resolve(key)));
    } catch {
      return null;
    }
  }
}

/** S3-compatible (AWS S3, Cloudflare R2, Backblaze B2...). The bucket must have public access BLOCKED. */
export class S3Storage implements PrivateStorage {
  private clientP: Promise<{ client: import("@aws-sdk/client-s3").S3Client; sdk: typeof import("@aws-sdk/client-s3") }>;
  constructor(private cfg: { bucket: string; region: string; endpoint?: string; accessKeyId: string; secretAccessKey: string }) {
    this.clientP = import("@aws-sdk/client-s3").then((sdk) => ({
      sdk,
      client: new sdk.S3Client({
        region: cfg.region,
        endpoint: cfg.endpoint || undefined,
        forcePathStyle: !!cfg.endpoint,
        credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      }),
    }));
  }
  async put(key: string, bytes: Uint8Array, contentType?: string) {
    const { client, sdk } = await this.clientP;
    await client.send(new sdk.PutObjectCommand({ Bucket: this.cfg.bucket, Key: key, Body: bytes, ContentType: contentType ?? "application/octet-stream", ServerSideEncryption: this.cfg.endpoint ? undefined : "AES256" }));
  }
  async get(key: string) {
    const { client, sdk } = await this.clientP;
    try {
      const res = await client.send(new sdk.GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      return res.Body ? await res.Body.transformToByteArray() : null;
    } catch {
      return null;
    }
  }
  /** Time-limited signed URL; the object itself is never public. */
  async presignGet(key: string, fileName: string, ttlSeconds: number) {
    const { client, sdk } = await this.clientP;
    const { getSignedUrl } = await import("@aws-sdk/s3-request-presigner");
    return getSignedUrl(
      client,
      new sdk.GetObjectCommand({ Bucket: this.cfg.bucket, Key: key, ResponseContentDisposition: `attachment; filename="${fileName.replace(/"/g, "")}"` }),
      { expiresIn: ttlSeconds },
    );
  }
}
