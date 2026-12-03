import { supabase } from "@/lib/supabase";

export type AnalyticsEvent = "sign_in" | "map_open" | "job_open" | "job_apply_click";

/**
 * Coarse usage counts for signed-in users of your own Supabase project; no email or location is stored.
 * Without a Supabase project this does nothing and sends nothing.
 */
export async function trackSignedInEvent(eventName: AnalyticsEvent): Promise<void> {
  if (!supabase) return;
  const { data } = await supabase.auth.getUser();
  if (!data.user) return;
  const { error } = await supabase
    .from("analytics_events")
    .insert({ user_id: data.user.id, event_name: eventName });
  if (error) console.warn("Could not record usage event:", error.message);
}
