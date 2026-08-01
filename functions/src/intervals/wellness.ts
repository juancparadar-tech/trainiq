/**
 * SUEÑO Y HRV DESDE INTERVALS.ICU
 * ---------------------------------------------------------------------------
 * Intervals expone el "wellness" diario del atleta (lo que sube el reloj:
 * sueño, HRV, pulso en reposo, peso). Threshold lo necesita para dos cosas:
 *
 *   1. Pintar el panel de sueño en la pestaña Condición (cantidad + calidad).
 *   2. Cruzarlo con el TSB: una noche corta se paga al día siguiente.
 *
 * Coste: una sola petición por sincronización (rango de fechas), y solo se
 * escriben los días que cambiaron. Un atleta activo genera ~30 escrituras el
 * primer día y 1-2 por sincronización después.
 *
 * Ubicación sugerida: functions/src/intervals/wellness.ts
 */

import { getFirestore } from "firebase-admin/firestore";

const db = getFirestore();
const BASE = "https://intervals.icu/api/v1";

export interface IntervalsCred { apiKey: string; athleteId: string }

interface WellnessDia {
  id: string;              // "YYYY-MM-DD"
  sleepSecs?: number | null;
  sleepScore?: number | null;
  sleepQuality?: number | null;   // 1-4 en Intervals (subjetivo)
  hrv?: number | null;
  restingHR?: number | null;
}

function auth(apiKey: string): string {
  return "Basic " + Buffer.from("API_KEY:" + apiKey).toString("base64");
}

function isoDia(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Trae el wellness de los últimos `dias` y lo guarda en
 * users/{uid}/wellness/{YYYY-MM-DD}.
 *
 * Silencioso a propósito: si el atleta no tiene reloj que registre sueño, o
 * Intervals responde vacío, no es un error — la app simplemente no pinta el
 * panel. Nunca debe tumbar el cálculo del estado.
 */
export async function sincronizarWellness(
  uid: string,
  cred: IntervalsCred,
  dias = 120,
): Promise<number> {
  if (!cred?.apiKey || !cred?.athleteId) return 0;

  const hasta = new Date();
  const desde = new Date(hasta.getTime() - dias * 86400000);
  const url = `${BASE}/athlete/${cred.athleteId}/wellness`
    + `?oldest=${isoDia(desde)}&newest=${isoDia(hasta)}`;

  let filas: WellnessDia[] = [];
  try {
    const resp = await fetch(url, { headers: { Authorization: auth(cred.apiKey) } });
    if (!resp.ok) return 0;
    filas = (await resp.json()) as WellnessDia[];
  } catch (e) {
    return 0;
  }
  if (!Array.isArray(filas) || !filas.length) return 0;

  // Solo los días con algo que decir sobre el sueño.
  const utiles = filas.filter((w) => w && w.id && (w.sleepSecs || w.sleepScore || w.hrv != null || w.restingHR != null));
  if (!utiles.length) return 0;

  // Qué hay ya guardado: evitar reescribir 120 documentos idénticos cada vez.
  const yaEstan = new Map<string, number>();
  try {
    const snap = await db.collection(`users/${uid}/wellness`)
      .where("__name__", ">=", utiles[utiles.length - 1].id)
      .select("sleepSecs")
      .get();
    snap.forEach((d) => yaEstan.set(d.id, ((d.data() as any).sleepSecs ?? 0)));
  } catch (e) { /* primera vez: no hay colección */ }

  const lote = db.batch();
  let escritos = 0;
  for (const w of utiles) {
    const secs = w.sleepSecs ?? 0;
    if (yaEstan.get(w.id) === secs && secs > 0) continue;   // sin cambios
    lote.set(db.doc(`users/${uid}/wellness/${w.id}`), {
      fecha: w.id,
      sleepSecs: secs || null,
      // sleepScore es 0-100. Si el reloj solo da sleepQuality (1-4), se
      // normaliza a la misma escala para que el front no tenga que saberlo.
      sleepScore: w.sleepScore ?? (w.sleepQuality ? Math.round((w.sleepQuality / 4) * 100) : null),
      hrv: w.hrv ?? null,
      restingHR: w.restingHR ?? null,
      at: Date.now(),
    }, { merge: true });
    escritos++;
    if (escritos >= 400) break;   // techo del batch de Firestore
  }
  if (!escritos) return 0;
  await lote.commit();
  return escritos;
}
