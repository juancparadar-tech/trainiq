import { sessionLoad } from "../engine";

export type CanonSport = "run" | "swim" | "bike" | "strength" | "other";

export interface Activity {
  sourceId: string;
  day: string;
  sport: CanonSport;
  distanceM: number;
  movingTimeS: number;
  elevationGainM: number;
  relativeEffort: number | null;
  avgHr: number | null;
  altitudeM: number | null;
  sources: string[];
  rawLoad: number;
  adjLoad: number;
}

const RUN = new Set(["Run", "TrailRun", "VirtualRun"]);
const SWIM = new Set(["Swim"]);
const BIKE = new Set(["Ride", "VirtualRide", "MountainBikeRide", "GravelRide"]);

function canonSport(t: string): CanonSport {
  if (RUN.has(t)) return "run";
  if (SWIM.has(t)) return "swim";
  if (BIKE.has(t)) return "bike";
  if (t.includes("Weight") || t === "Workout" || t === "HighIntensityIntervalTraining") return "strength";
  return "other";
}

export function altitudeFactor(altitudeM: number | null, thresholdM = 1500, coeffPer1000m = 0.06): number {
  if (altitudeM === null || altitudeM <= thresholdM) return 1.0;
  const excessKm = (altitudeM - thresholdM) / 1000;
  return round4(1 / (1 + coeffPer1000m * excessKm));
}

export interface StravaActivity {
  id: string | number;
  sport_type?: string;
  type?: string;
  start_date_local?: string;
  start_local?: string;
  distance?: number;
  moving_time?: number;
  total_elevation_gain?: number;
  elevation_gain?: number;
  suffer_score?: number;
  relative_effort?: number;
  average_heartrate?: number;
  summary?: {
    distance?: number; moving_time?: number; elevation_gain?: number;
    relative_effort?: number; average_heartrate?: number;
  };
}

export function normalizeStravaActivity(raw: StravaActivity, altitudeM: number | null = null): Activity {
  const s = raw.summary ?? {};
  const dateStr = raw.start_date_local ?? raw.start_local ?? "";
  const day = dateStr ? dateStr.slice(0, 10) : "1970-01-01";
  const sportType = raw.sport_type ?? raw.type ?? "";
  const re = raw.suffer_score ?? raw.relative_effort ?? s.relative_effort ?? null;
  const movingTime = raw.moving_time ?? s.moving_time ?? 0;
  const avgHr = raw.average_heartrate ?? s.average_heartrate ?? null;
  const distance = raw.distance ?? s.distance ?? 0;
  const elevation = raw.total_elevation_gain ?? raw.elevation_gain ?? s.elevation_gain ?? 0;

  const rawLoad = sessionLoad(re, movingTime, avgHr);
  const adjLoad = round1(rawLoad * altitudeFactor(altitudeM));
  return {
    sourceId: String(raw.id), day, sport: canonSport(sportType),
    distanceM: distance, movingTimeS: movingTime,
    elevationGainM: elevation, relativeEffort: re,
    avgHr, altitudeM,
    sources: ["strava"], rawLoad, adjLoad,
  };
}

export function dailyLoadsFrom(activities: Activity[], adjusted = true): Map<string, number> {
  const out = new Map<string, number>();
  for (const a of activities) {
    out.set(a.day, (out.get(a.day) ?? 0) + (adjusted ? a.adjLoad : a.rawLoad));
  }
  return out;
}

function round1(n: number): number { return Math.round(n * 10) / 10; }
function round4(n: number): number { return Math.round(n * 1e4) / 1e4; }