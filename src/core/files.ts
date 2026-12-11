import { randomUUID } from "node:crypto";
import path from "node:path";

export type FileKind = "product" | "image";

const PRODUCT_EXT = new Set([".zip", ".pdf", ".epub", ".docx", ".xlsx", ".pptx", ".txt", ".md", ".json", ".csv", ".psd", ".ai", ".fig", ".mp4"]);
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

export const LIMITS = {
  productBytes: 200 * 1024 * 1024,
  imageBytes: 5 * 1024 * 1024,
} as const;

// Extensions that are never accepted even if someone adds them to an allowlist by mistake.
const BLOCKED_EXT = new Set([".exe", ".dll", ".bat", ".cmd", ".com", ".scr", ".msi", ".sh", ".ps1", ".vbs", ".jar", ".apk", ".php", ".html", ".htm", ".svg"]);

const MAGIC: Record<string, (b: Uint8Array) => boolean> = {
  ".zip": (b) => b[0] === 0x50 && b[1] === 0x4b,
  ".docx": (b) => b[0] === 0x50 && b[1] === 0x4b,
  ".xlsx": (b) => b[0] === 0x50 && b[1] === 0x4b,
  ".pptx": (b) => b[0] === 0x50 && b[1] === 0x4b,
  ".epub": (b) => b[0] === 0x50 && b[1] === 0x4b,
  ".pdf": (b) => b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46,
  ".png": (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  ".jpg": (b) => b[0] === 0xff && b[1] === 0xd8,
  ".jpeg": (b) => b[0] === 0xff && b[1] === 0xd8,
  ".gif": (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46,
  ".webp": (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46,
};

export interface FileCheck {
  ok: boolean;
  error?: string;
  ext?: string;
}

/** Validate name, size and magic bytes (does not trust the client-supplied MIME type). */
export function validateUpload(kind: FileKind, fileName: string, bytes: Uint8Array): FileCheck {
  const ext = path.extname(fileName).toLowerCase();
  if (BLOCKED_EXT.has(ext)) return { ok: false, error: `File type ${ext} is not allowed` };
  const allowed = kind === "image" ? IMAGE_EXT : PRODUCT_EXT;
  if (!allowed.has(ext)) return { ok: false, error: `File type ${ext || "(none)"} is not allowed` };
  const max = kind === "image" ? LIMITS.imageBytes : LIMITS.productBytes;
  if (bytes.byteLength === 0) return { ok: false, error: "File is empty" };
  if (bytes.byteLength > max) return { ok: false, error: `File exceeds ${Math.round(max / 1024 / 1024)} MB limit` };
  const magic = MAGIC[ext];
  if (magic && !magic(bytes)) return { ok: false, error: "File content does not match its extension" };
  return { ok: true, ext };
}

/** Opaque storage key; never derived from the user-supplied file name. */
export function newStorageKey(kind: FileKind, ownerId: string, ext: string): string {
  return `${kind === "image" ? "public-images" : "private-products"}/${ownerId}/${randomUUID()}${ext}`;
}

/** Strip path and control characters from a name used in Content-Disposition. */
export function safeDownloadName(name: string): string {
  return path.basename(name).replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "download";
}

export interface MalwareScanner {
  scan(bytes: Uint8Array, fileName: string): Promise<"clean" | "infected" | "unscanned">;
}

/** Used when no scanning service is configured: files are honestly recorded as "unscanned". */
export class NoopScanner implements MalwareScanner {
  async scan() {
    return "unscanned" as const;
  }
}

/** Posts bytes to an HTTP scanning service that answers {"clean": boolean}. */
export class HttpScanner implements MalwareScanner {
  constructor(private url: string, private token?: string) {}
  async scan(bytes: Uint8Array, fileName: string) {
    try {
      const res = await fetch(this.url, {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent(fileName),
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: bytes as unknown as BodyInit,
      });
      if (!res.ok) return "unscanned" as const;
      const json = (await res.json()) as { clean?: boolean };
      return json.clean === true ? ("clean" as const) : ("infected" as const);
    } catch {
      return "unscanned" as const;
    }
  }
}

// ------------------------------------------------------------------ storage
export interface PrivateStorage {
  put(key: string, bytes: Uint8Array, contentType?: string): Promise<void>;
  /** Returns bytes for server-side streaming (local driver) or null if a presigned URL is used instead. */
  get(key: string): Promise<Uint8Array | null>;
  /** Short-lived direct URL (S3/R2). Optional; local driver omits it. */
  presignGet?(key: string, fileName: string, ttlSeconds: number): Promise<string>;
}

/** In-memory storage for tests. */
export class MemoryStorage implements PrivateStorage {
  files = new Map<string, Uint8Array>();
  presignGet?: (key: string, fileName: string, ttlSeconds: number) => Promise<string>;
  async put(key: string, bytes: Uint8Array) {
    this.files.set(key, bytes);
  }
  async get(key: string) {
    return this.files.get(key) ?? null;
  }
}
