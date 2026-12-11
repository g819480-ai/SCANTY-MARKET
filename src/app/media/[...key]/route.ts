import type { NextRequest } from "next/server";
import { getCtx } from "@/server/runtime";

export const runtime = "nodejs";

const TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };

/** Serves ONLY public product/profile images. Product files live under a different prefix and are never reachable here. */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ key: string[] }> }) {
  const key = (await params).key.map(decodeURIComponent).join("/");
  const ext = key.slice(key.lastIndexOf(".")).toLowerCase();
  if (!key.startsWith("public-images/") || key.includes("..") || !TYPES[ext]) return new Response("Not found", { status: 404 });
  const ctx = await getCtx();
  const bytes = await ctx.storage.get(key);
  if (!bytes) return new Response("Not found", { status: 404 });
  return new Response(bytes as unknown as BodyInit, {
    headers: { "content-type": TYPES[ext], "cache-control": "public, max-age=86400, immutable", "x-content-type-options": "nosniff" },
  });
}
