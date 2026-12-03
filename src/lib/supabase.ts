import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * Supabase is optional. The client exists only when both variables are set to
 * your own project; otherwise it is `null`, the app reads the local jobs file
 * (see src/lib/regionJobs.ts) and nothing is sent to Supabase.
 */
const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

export const supabase: SupabaseClient | null = url && anonKey ? createClient(url, anonKey) : null;
