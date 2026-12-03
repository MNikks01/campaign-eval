"use server";

import { revalidatePath } from "next/cache";
import { apiPost } from "@/lib/api";

export type FormState = { error: string | null; created: number };

/** Creates a rubric from the builder. The API validates it; its 400 message is shown on the form. */
export async function createRubric(prev: FormState, form: FormData): Promise<FormState> {
  const raw = form.get("rubric");
  if (typeof raw !== "string") return { ...prev, error: "The form sent invalid data" };
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { ...prev, error: "The form sent invalid data" };
  }
  const res = await apiPost("/v1/rubrics", body);
  if (!res.ok) return { ...prev, error: res.error };
  revalidatePath("/rubrics");
  return { error: null, created: prev.created + 1 };
}
