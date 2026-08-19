/**
 * Threshold — Cliente Intervals.icu
 * ------------------------------------------------------------------
 * Empuja entrenos planeados al calendario de Intervals.icu del atleta.
 * Intervals.icu luego los sincroniza automáticamente al Garmin (y Coros/Wahoo/etc).
 *
 * Autenticación: API Key del atleta (Basic auth, usuario "API_KEY").
 * La key se guarda cifrada en reposo (como los tokens de Strava). NO es la
 * contraseña del usuario: es un token de solo-datos que él genera y puede revocar.
 */

const BASE = "https://intervals.icu/api/v1";

/** Header de autenticación Basic con la API Key. */
function authHeader(apiKey: string): string {
  const creds = Buffer.from(`API_KEY:${apiKey}`).toString("base64");
  return `Basic ${creds}`;
}

export interface IntervalsEvent {
  name: string;
  category: "WORKOUT";
  start_date_local: string; // ISO local, ej "2026-07-08T06:00:00"
  type: string;             // "Run"
  description: string;      // estructura del entreno
  external_id: string;      // "threshold-<uid>-<sem>-<dia>" para upsert/borrado idempotente
}

/**
 * Deduce el Athlete ID a partir de solo la API Key.
 * Intervals.icu acepta el alias "0" para referirse al atleta dueño de la key:
 *   GET /athlete/0  ->  devuelve el perfil, con su id real (ej "i123456").
 * Así el usuario solo pega la API Key y no tiene que buscar su Athlete ID.
 * Devuelve el id (string) o null si la key es inválida / no se pudo resolver.
 */
export async function resolveAthleteId(apiKey: string): Promise<string | null> {
  try {
    const res = await fetch(`${BASE}/athlete/0`, {
      headers: { Authorization: authHeader(apiKey) },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { id?: string | number };
    if (data && data.id !== undefined && data.id !== null) {
      return String(data.id);
    }
    return null;
  } catch {
    return null;
  }
}

/** Crea (o actualiza vía upsert) un entreno planeado en el calendario. */
export async function pushEvent(apiKey: string, athleteId: string, ev: IntervalsEvent): Promise<void> {
  const res = await fetch(`${BASE}/athlete/${athleteId}/events?upsertOnUid=true`, {
    method: "POST",
    headers: { Authorization: authHeader(apiKey), "Content-Type": "application/json" },
    body: JSON.stringify(ev),
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Intervals push falló (${res.status}): ${txt.slice(0, 200)}`);
  }
}

/** Lista los eventos (entrenos planeados) en un rango de fechas. */
export async function listEvents(apiKey: string, athleteId: string, oldest: string, newest: string): Promise<any[]> {
  const res = await fetch(
    `${BASE}/athlete/${athleteId}/events?oldest=${oldest}&newest=${newest}&category=WORKOUT`,
    { headers: { Authorization: authHeader(apiKey) } }
  );
  if (!res.ok) throw new Error(`Intervals list falló (${res.status})`);
  return (await res.json()) as any[];
}

/** Borra un evento por su id interno de Intervals. */
export async function deleteEvent(apiKey: string, athleteId: string, eventId: string | number): Promise<void> {
  const res = await fetch(`${BASE}/athlete/${athleteId}/events/${eventId}`, {
    method: "DELETE",
    headers: { Authorization: authHeader(apiKey) },
  });
  // 404 = ya no existe, lo tratamos como ok
  if (!res.ok && res.status !== 404) {
    throw new Error(`Intervals delete falló (${res.status})`);
  }
}

/**
 * Borra todos los entrenos previos de Threshold (external_id que empieza con
 * alguno de los prefijos dados). Acepta varios prefijos para poder limpiar,
 * en la misma pasada, tanto los eventos nuevos como los que quedaron con el
 * external_id antiguo de cuando la app se llamaba TrainIQ.
 */
export async function deleteThresholdEvents(apiKey: string, athleteId: string, prefijos: string[], oldest: string, newest: string): Promise<number> {
  const eventos = await listEvents(apiKey, athleteId, oldest, newest);
  let borrados = 0;
  for (const e of eventos) {
    const extId = e.external_id ?? "";
    if (typeof extId === "string" && prefijos.some((p) => extId.startsWith(p))) {
      await deleteEvent(apiKey, athleteId, e.id);
      borrados++;
    }
  }
  return borrados;
}

/** Verifica que la API Key + athleteId son válidos (para la conexión inicial). */
export async function verifyCredentials(apiKey: string, athleteId: string): Promise<boolean> {
  try {
    const res = await fetch(`${BASE}/athlete/${athleteId}`, {
      headers: { Authorization: authHeader(apiKey) },
    });
    return res.ok;
  } catch {
    return false;
  }
}