import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import * as auth from "@/services/auth";
import { SESSION_COOKIE } from "./api";
import { getCtx } from "./runtime";

/** For server components: current user or null. Role always comes from the database. */
export async function currentUser() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const ctx = await getCtx();
  return auth.authenticate(ctx, token);
}

export async function requireUser(next = "/") {
  const a = await currentUser();
  if (!a) redirect(`/login?next=${encodeURIComponent(next)}`);
  return a;
}

export async function requireAdminPage() {
  const a = await requireUser("/admin");
  if (a.actor.role !== "admin") redirect("/");
  return a;
}
