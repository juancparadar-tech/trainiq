/**
 * Threshold — PMC desde Intervals.icu
 * ============================================================================
 * DECISION DE ARQUITECTURA (validada con datos reales, jul 2026):
 * El PMC (CTL/ATL/TSB) NO lo calcula Threshold. Se LEE de Intervals.icu.
 *
 * Por que: el PMC es el estandar de Banister que toda herramienta calcula igual;
 * no es la ciencia diferenciadora de Threshold (esa es ETP/CS, Evidence, Readiness).
 * Intervals ya expone ctl/atl por dia via API, con su TSS propio y auditado, y
 * coincide con lo que ve el coach. Calcular un TRIMP propio producia otra escala
 * (Banister crudo dio 328 para un long run que Intervals valora en 132) y exigia
 * meses de calibracion para IGUALAR algo que se puede leer gratis.
 *
 * Strava sigue siendo la fuente de las ACTIVIDADES y STREAMS (para ETP/CS,
 * Evidence Score y emparejamiento de sesiones). Solo el PMC migra a Intervals.
 *
 * FUENTE UNICA: si el atleta no tiene Intervals conectado, el estado no se puede
 * calcular (decision "a"). Se comunica como precondicion, no como error interno.
 * ============================================================================
 */
import { HttpsError } from "firebase-functions/v2/https";

export interface PMCPoint { day: string; load: number; ctl: number; atl: number; tsb: number; }

interface WellnessDay {
  id: string;            // fecha YYYY-MM-DD
  ctl?: number | null;
  atl?: number | null;
  atlLoad?: number | null;
  ctlLoad?: number | null;
  restingHR?: number | null;
}

/** Credenciales de Intervals guardadas en connections/intervals (campo enc). */
export interface IntervalsCred { apiKey: string; athleteId: string; }

/**
 * Lee el wellness de Intervals y devuelve la serie PMC en el shape que el motor
 * ya consume: PMCPoint[] con {day, load, ctl, atl, tsb}. tsb = ctl - atl.
 *
 * @param cred   apiKey + athleteId (desencriptados por el caller)
 * @param dias   ventana hacia atras (default 200, igual que la de Strava)
 * @param fetchFn inyectable para tests; por defecto usa fetch global de Node.
 */
export async function pmcDesdeIntervals(
  cred: IntervalsCred,
  dias = 200,
  fetchFn: typeof fetch = fetch,
): Promise<PMCPoint[]> {
  if (!cred?.apiKey || !cred?.athleteId) {
    throw new HttpsError("failed-precondition", "Intervals.icu no conectado. Conecta tu cuenta para calcular tu estado.");
  }

  const hoy = new Date();
  const desde = new Date(hoy.getTime() - dias * 86400000);
  const oldest = desde.toISOString().slice(0, 10);
  const newest = hoy.toISOString().slice(0, 10);

  const auth = Buffer.from("API_KEY:" + cred.apiKey).toString("base64");
  const url = "https://intervals.icu/api/v1/athlete/" + cred.athleteId +
    "/wellness?oldest=" + oldest + "&newest=" + newest;

  let resp: Response;
  try {
    resp = await fetchFn(url, { headers: { Authorization: "Basic " + auth } });
  } catch (e) {
    throw new HttpsError("unavailable", "No se pudo contactar Intervals.icu: " + (e as Error).message);
  }

  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    if (resp.status === 401 || resp.status === 403) {
      throw new HttpsError("failed-precondition", "Credenciales de Intervals.icu invalidas. Reconecta tu cuenta.");
    }
    throw new HttpsError("unavailable", "Intervals.icu respondio " + resp.status + ": " + t.slice(0, 120));
  }

  const dataUnknown = await resp.json();
  if (!Array.isArray(dataUnknown)) {
    throw new HttpsError("internal", "Respuesta inesperada de Intervals.icu (no es lista).");
  }
  const data = dataUnknown as WellnessDay[];

  // Ordenar por fecha ascendente y construir la serie.
  // Intervals ya entrega ctl/atl calculados; NO recalculamos nada.
  const puntos: PMCPoint[] = data
    .filter((w) => w && w.id)
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((w) => {
      const ctl = num(w.ctl);
      const atl = num(w.atl);
      const load = num(w.atlLoad ?? w.ctlLoad); // carga diaria (informativa; el PMC ya viene resuelto)
      return {
        day: w.id,
        load: round1(load),
        ctl: round1(ctl),
        atl: round1(atl),
        tsb: round1(ctl - atl),
      };
    });

  if (puntos.length === 0) {
    throw new HttpsError("failed-precondition", "Intervals.icu no devolvio datos de wellness. Verifica que tu cuenta tenga actividades sincronizadas.");
  }

  return puntos;
}

/** FC de reposo: media movil de los ultimos N dias con restingHR valido.
 *  Para el TRIMP y para mostrar al atleta. Devuelve null si no hay datos. */
export function hrRestMedia(data: WellnessDay[], nDias = 14): number | null {
  const validos = data
    .filter((w) => typeof w.restingHR === "number" && (w.restingHR as number) > 0)
    .sort((a, b) => (a.id < b.id ? 1 : -1))   // mas reciente primero
    .slice(0, nDias)
    .map((w) => w.restingHR as number);
  if (validos.length === 0) return null;
  return Math.round(validos.reduce((a, b) => a + b, 0) / validos.length);
}

function num(x: number | null | undefined): number { return typeof x === "number" && !Number.isNaN(x) ? x : 0; }
function round1(n: number): number { return Math.round(n * 10) / 10; }


/**
 * Lee el umbral de carrera que Intervals.icu calcula/almacena para el atleta.
 * Fuente para el Bias Vote (punto 5): es un voto externo, NUNCA reemplaza el ETP.
 *
 * El endpoint /athlete/{id} devuelve sportSettings[]; el bloque de carrera
 * (types incluye "Run") trae threshold_pace en METROS/SEGUNDO (a pesar de que
 * pace_units diga MINS_KM — ese campo es solo el formato de display).
 *
 * @returns umbral en s/km, o null si Intervals no tiene un umbral de carrera.
 */
export async function umbralCarreraIntervals(
  cred: IntervalsCred,
  fetchFn: typeof fetch = fetch,
): Promise<number | null> {
  if (!cred?.apiKey || !cred?.athleteId) return null;

  const auth = Buffer.from("API_KEY:" + cred.apiKey).toString("base64");
  const url = "https://intervals.icu/api/v1/athlete/" + cred.athleteId;

  let resp: Response;
  try {
    resp = await fetchFn(url, { headers: { Authorization: "Basic " + auth } });
  } catch {
    return null; // el voto es opcional: si falla, no bloquea el estado
  }
  if (!resp.ok) return null;

  let data: any;
  try { data = await resp.json(); } catch { return null; }

  const settings = Array.isArray(data?.sportSettings) ? data.sportSettings : [];
  // El bloque de carrera: types incluye "Run".
  const run = settings.find((ss: any) =>
    Array.isArray(ss?.types) && ss.types.includes("Run"));
  if (!run) return null;

  const mps = run.threshold_pace; // metros/segundo
  if (typeof mps !== "number" || mps <= 0) return null;

  // m/s -> s/km:  1000 m / (mps m/s) = s por km
  return Math.round(1000 / mps);
}

/**
 * Umbral de natación (CSS, Critical Swim Speed) que Intervals.icu guarda para
 * el atleta. Misma fuente única que el umbral de carrera: no se inventa, se
 * lee. Si el atleta no lo tiene configurado en Intervals (Settings → Swim),
 * devuelve null — y el llamador debe decírselo así, no asumir un valor.
 *
 * @returns umbral en s/100m, o null si Intervals no tiene un umbral de swim.
 */
export async function umbralNatacionIntervals(
  cred: IntervalsCred,
  fetchFn: typeof fetch = fetch,
): Promise<number | null> {
  if (!cred?.apiKey || !cred?.athleteId) return null;

  const auth = Buffer.from("API_KEY:" + cred.apiKey).toString("base64");
  const url = "https://intervals.icu/api/v1/athlete/" + cred.athleteId;

  let resp: Response;
  try {
    resp = await fetchFn(url, { headers: { Authorization: "Basic " + auth } });
  } catch {
    return null;
  }
  if (!resp.ok) return null;

  let data: any;
  try { data = await resp.json(); } catch { return null; }

  const settings = Array.isArray(data?.sportSettings) ? data.sportSettings : [];
  const swim = settings.find((ss: any) =>
    Array.isArray(ss?.types) && (ss.types.includes("Swim") || ss.types.includes("OpenWaterSwim")));
  if (!swim) return null;

  const mps = swim.threshold_pace; // metros/segundo, igual que en Run
  if (typeof mps !== "number" || mps <= 0) return null;

  // m/s -> s/100m: 100 m / (mps m/s) = s por 100m
  return Math.round(100 / mps);
}
