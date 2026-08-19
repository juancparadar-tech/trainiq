/**
 * Threshold — Estimación de umbral por BANDA DE FRECUENCIA CARDÍACA (C2).
 *
 * FILOSOFÍA (validada con el coach):
 *  - El umbral refleja la FORMA ACTUAL del atleta, no un pico histórico aspiracional.
 *  - Se mide el ritmo real que el atleta sostiene cuando su FC está en la banda de su
 *    FC umbral (±banda), usando los streams FC+velocidad de sus carreras recientes.
 *  - La FC no tiene ruido de GPS: anclar en FC y leer el ritmo ahí es lo más robusto
 *    que se puede hacer con datos de Strava.
 *  - Se usa la MEDIANA (no el promedio) para ignorar los picos de GPS urbano.
 *  - El ritmo se guarda TAL CUAL se corre en el entorno de entrenamiento (p.ej. Bogotá
 *    a 2600m). NO se normaliza a nivel del mar: son los ritmos que el atleta correrá.
 *  - Si no hay suficiente esfuerzo reciente cerca del umbral, NO se inventa un número:
 *    se devuelve null con un motivo honesto (el motor cae a HR o pide un test).
 *
 * Parámetros acordados:
 *  - Ventana primaria: 45 días (se amplía a 60/90 solo si no hay datos suficientes).
 *  - Ancho de banda de FC: ±5 ppm alrededor de la FC umbral.
 *  - Mínimo de puntos en banda para dar resultado: ~5 min de esfuerzo (MIN_PUNTOS_BANDA).
 *  - FC umbral: manual si el atleta la conoce; si no, estimada como % de FCmáx.
 */

import { HrVelStream } from "../strava/client";

// ---- Constantes de método (audita el coach) ----
export const VENTANAS_DIAS = [45, 60, 90] as const;
export const BANDA_FC = 5;                 // ±5 ppm
export const MIN_PUNTOS_BANDA = 60;        // ~5 min a resolución media (~1 pt cada ~5s)
export const MIN_CARRERAS = 1;             // al menos 1 carrera con banda válida
export const FC_UMBRAL_PCT_FCMAX = 0.88;   // opción A: 88% de FCmáx si no hay manual
export const VEL_MIN_MS = 0.5;             // descartar puntos casi parados (ruido/paradas)
export const PACE_MIN_SEG = 180;           // 3:00/km — descartar picos GPS absurdos (rápidos)
export const PACE_MAX_SEG = 720;           // 12:00/km — descartar caminata/paradas (lentos)

/** Estima la FC umbral desde la FCmáx observada (opción A). */
export function fcUmbralDesdeFCmax(fcmax: number): number {
  return Math.round(fcmax * FC_UMBRAL_PCT_FCMAX);
}

/** Mediana robusta. Devuelve null para lista vacía. */
export function mediana(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Metadatos mínimos de una carrera candidata (con su id de Strava para traer streams). */
export interface CarreraCandidata {
  id: string | number;
  day: string;          // YYYY-MM-DD
  sport: string;        // "run"
  distanceM: number;
  movingTimeS: number;
}

/** Resultado del cálculo, con trazabilidad para auditar. */
export interface UmbralResult {
  umbralSegPorKm: number | null;   // ritmo umbral (seg/km) o null si no hay datos
  fcUmbralUsada: number;           // FC umbral con la que se midió
  fcUmbralManual: boolean;         // si vino del atleta o fue estimada
  ventanaDias: number | null;      // ventana que terminó usándose
  carrerasUsadas: number;          // cuántas carreras aportaron banda válida
  puntosTotales: number;           // puntos en banda sumados (transparencia)
  motivo: string;                  // explicación legible (para UI / coach)
}

/**
 * Extrae el ritmo mediano (seg/km) en la banda de FC de UN stream.
 * Devuelve { pace, puntos } o null si no hay suficientes puntos en banda.
 */
export function ritmoEnBandaFC(
  st: HrVelStream,
  fcUmbral: number,
  banda = BANDA_FC,
): { pace: number; puntos: number } | null {
  const lo = fcUmbral - banda;
  const hi = fcUmbral + banda;
  const paces: number[] = [];
  for (let i = 0; i < st.n; i++) {
    const hr = st.hr[i];
    const vel = st.velMs[i];
    if (hr < lo || hr > hi) continue;
    if (vel <= VEL_MIN_MS) continue;         // parado/ruido
    const pace = 1000 / vel;                 // m/s -> seg/km
    if (pace < PACE_MIN_SEG || pace > PACE_MAX_SEG) continue; // picos GPS
    paces.push(pace);
  }
  if (paces.length < MIN_PUNTOS_BANDA) return null;
  const med = mediana(paces);
  if (med === null) return null;
  return { pace: med, puntos: paces.length };
}

/**
 * Calcula el umbral a partir de streams ya traídos (FC+vel) de las carreras candidatas.
 *
 * `streamsPorCarrera`: mapa id -> HrVelStream (null si no se pudo traer).
 * Separado de la traída de red para poder testear la lógica pura sin llamar a Strava.
 *
 * Estrategia de ventana: intenta 45 días; si no logra MIN_CARRERAS con banda válida,
 * amplía a 60, luego 90. Así un atleta que corre poco igual obtiene un número honesto.
 */
export function calcularUmbralDesdeStreams(
  candidatas: CarreraCandidata[],
  streamsPorCarrera: Map<string, HrVelStream | null>,
  fcUmbral: number,
  fcUmbralManual: boolean,
  hoyMs: number = Date.now(),
): UmbralResult {
  const diasAtras = (d: string) =>
    (hoyMs - new Date(d + "T12:00:00").getTime()) / 86400000;

  const base: Omit<UmbralResult, "umbralSegPorKm" | "motivo"> = {
    fcUmbralUsada: fcUmbral,
    fcUmbralManual,
    ventanaDias: null,
    carrerasUsadas: 0,
    puntosTotales: 0,
  };

  for (const ventana of VENTANAS_DIAS) {
    const enVentana = candidatas.filter(
      (c) => c.sport === "run" && diasAtras(c.day) <= ventana,
    );

    const medianasPorCarrera: number[] = [];
    let puntos = 0;
    for (const c of enVentana) {
      const st = streamsPorCarrera.get(String(c.id));
      if (!st) continue;
      const r = ritmoEnBandaFC(st, fcUmbral);
      if (!r) continue;
      medianasPorCarrera.push(r.pace);
      puntos += r.puntos;
    }

    if (medianasPorCarrera.length >= MIN_CARRERAS) {
      // Mediana de las medianas: robusta ante una carrera atípica.
      const umbral = mediana(medianasPorCarrera);
      return {
        umbralSegPorKm: umbral === null ? null : Math.round(umbral),
        ...base,
        ventanaDias: ventana,
        carrerasUsadas: medianasPorCarrera.length,
        puntosTotales: puntos,
        motivo:
          `Umbral estimado desde ${medianasPorCarrera.length} carrera(s) ` +
          `en los últimos ${ventana} días, midiendo tu ritmo a FC ${fcUmbral}±${BANDA_FC}.`,
      };
    }
  }

  // No hubo suficiente esfuerzo reciente cerca del umbral: honestidad, no inventar.
  return {
    umbralSegPorKm: null,
    ...base,
    motivo:
      `No hay suficiente esfuerzo reciente cerca de tu FC umbral (${fcUmbral}±${BANDA_FC}). ` +
      `Corre un rodaje con tramos fuertes o haz un test de umbral para calibrar tus ritmos.`,
  };
}

/**
 * Selecciona las carreras candidatas de las que vale la pena traer streams.
 * Filtra por deporte, duración y ventana amplia (la más grande de VENTANAS_DIAS),
 * para NO pedir streams de todo el historial (cuida el rate limit de Strava).
 * Se ordenan de más reciente a más antigua y se limita a `maxCarreras`.
 */
export function seleccionarCandidatas(
  acts: CarreraCandidata[],
  hoyMs: number = Date.now(),
  maxCarreras = 12,
): CarreraCandidata[] {
  const ventanaMax = VENTANAS_DIAS[VENTANAS_DIAS.length - 1];
  const diasAtras = (d: string) =>
    (hoyMs - new Date(d + "T12:00:00").getTime()) / 86400000;
  return acts
    .filter(
      (c) =>
        c.sport === "run" &&
        c.movingTimeS >= 1200 &&    // >=20 min: descarta ruido
        c.distanceM >= 3000 &&      // >=3 km
        diasAtras(c.day) <= ventanaMax,
    )
    .sort((a, b) => (a.day < b.day ? 1 : -1)) // recientes primero
    .slice(0, maxCarreras);
}