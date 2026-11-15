"use client";

import { useSyncExternalStore } from "react";

/**
 * The job seeker's own shortlist: jobs they saved or applied to. Kept in this
 * browser (localStorage) and shared live between open tabs, so the map and the
 * flight mode always agree. No account needed.
 */

export type TrackStatus = "saved" | "applied";

export interface TrackedJob {
  status: TrackStatus;
  /** ISO time of the last change. */
  at: string;
}

type TrackerState = Readonly<Record<string, TrackedJob>>;

const STORAGE_KEY = "jobmap-tracker-v1";
const EMPTY: TrackerState = Object.freeze({});
const listeners = new Set<() => void>();
let cache: TrackerState | null = null;

function read(): TrackerState {
  if (cache) return cache;
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
    const clean: Record<string, TrackedJob> = {};
    if (parsed && typeof parsed === "object") {
      for (const [id, entry] of Object.entries(parsed as Record<string, Partial<TrackedJob>>)) {
        if (entry?.status === "saved" || entry?.status === "applied") {
          clean[id] = { status: entry.status, at: typeof entry.at === "string" ? entry.at : new Date(0).toISOString() };
        }
      }
    }
    cache = clean;
  } catch {
    cache = {};
  }
  return cache;
}

function write(next: TrackerState) {
  cache = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Private mode or full storage: the list still works until the tab closes.
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY) return;
    cache = null;
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Set a job's status, or clear it with null. */
export function setJobStatus(jobId: string, status: TrackStatus | null) {
  const next = { ...read() };
  if (status) next[jobId] = { status, at: new Date().toISOString() };
  else delete next[jobId];
  write(next);
}

/** Saved / applied jobs, keyed by job id. Empty during server rendering. */
export function useTracker(): TrackerState {
  return useSyncExternalStore(subscribe, read, () => EMPTY);
}
