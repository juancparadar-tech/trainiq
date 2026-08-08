/**
 * LTHR — FC de umbral de lactato, y zonas de FC ancladas a ella.
 * Modelo firmado por el coach (Threshold_Modelo_Zonas, 9-ago-2026).
 * Se prescribe por RITMO; estas zonas de FC son control/lectura.
 */
import { mejorEsfuerzoDuracion, distanciaAcumulada } from "./cs";

interface HrVelStream {
  hr: number[]; velMs: number[]; timeS: number[]; n: number;
  fecha?: string; stravaId?: string;
}
export type MetodoLTHR = "primario" | "fallback";
export interface ResultadoLTHR {
  lthr: number; metodo: MetodoLTHR; esProvisional: boolean;
  confianza: number; detalle: string;
}
export const LTHR_DUR_PRIMARIO_S = 1200;   // 20 min
export const LTHR_MIN_ESFUERZOS_FALLBACK = 3;
const DURS_FALLBACK = [720, 1200, 1800];   // 12, 20, 30 min

/**
 * VALIDACION DE INTENSIDAD (clave): un esfuerzo de 20 min NO es de umbral solo
 * por durar 20 min. Debe ir a INTENSIDAD de umbral. Se exige que su FC llegue
 * al menos a UMBRAL_FC_REL de la FCmax; si no, es un rodaje largo (como una
 * tirada larga comoda) y NO fija la LTHR. Sin esto, el "mejor 20 min" de una
 * tirada larga suave hunde la LTHR igual que hundia el ETP.
 */
const UMBRAL_FC_REL = 0.88;   // ~88% FCmax: piso de intensidad de umbral

function lthrPrimaria(streams: HrVelStream[], fcMax: number): ResultadoLTHR | null {
  const pisoFC = fcMax * UMBRAL_FC_REL;
  let mejor: ResultadoLTHR | null = null;
  for (const st of streams) {
    if (!st.timeS?.length) continue;
    const dist = distanciaAcumulada(st as any);
    const e = mejorEsfuerzoDuracion(st as any, dist, LTHR_DUR_PRIMARIO_S, st.stravaId || "", st.fecha || "");
    if (!e || !e.fcMedia || e.fcMedia >= fcMax) continue;
    if (e.fcMedia < pisoFC) continue;  // no es de umbral: es rodaje largo
    if (!mejor || e.fcMedia > mejor.lthr) {
      mejor = { lthr: e.fcMedia, metodo: "primario", esProvisional: false, confianza: 0.85,
        detalle: `FC media de un esfuerzo continuo de ${Math.round(e.duracionS/60)} min a ${e.paceSegKm}s/km (FC ${e.fcMedia}).` };
    }
  }
  return mejor;
}

function lthrFallback(streams: HrVelStream[], fcMax: number): ResultadoLTHR | null {
  const pisoFC = fcMax * (UMBRAL_FC_REL - 0.03); // fallback algo mas permisivo (~85%)
  const fcs: number[] = [];
  for (const st of streams) {
    if (!st.timeS?.length) continue;
    const dist = distanciaAcumulada(st as any);
    for (const dur of DURS_FALLBACK) {
      const e = mejorEsfuerzoDuracion(st as any, dist, dur, st.stravaId || "", st.fecha || "");
      if (e && e.fcMedia && e.fcMedia < fcMax && e.fcMedia >= pisoFC) fcs.push(e.fcMedia);
    }
  }
  if (fcs.length < LTHR_MIN_ESFUERZOS_FALLBACK) return null;
  fcs.sort((a, b) => b - a);
  const top = fcs.slice(0, Math.max(3, Math.ceil(fcs.length / 2)));
  const lthr = Math.round(top.reduce((s, x) => s + x, 0) / top.length);
  if (lthr >= fcMax) return null;
  return { lthr, metodo: "fallback", esProvisional: true, confianza: 0.4,
    detalle: `Media de las FC mas altas de ${fcs.length} esfuerzos de umbral (12-30 min). Provisional (sin esfuerzo continuo de 20+ min a intensidad de umbral).` };
}

export function calcularLTHR(streams: HrVelStream[], fcMax: number | null): ResultadoLTHR | null {
  if (!fcMax || fcMax <= 0) return null;
  return lthrPrimaria(streams, fcMax) ?? lthrFallback(streams, fcMax);
}

export interface ZonasFC { Z1: [number, number]; Z2: [number, number]; Z3: [number, number]; Z4: [number, number]; Z5: [number, number]; }
export function zonasDesdeLTHR(lthr: number): ZonasFC {
  const pct = (p: number) => Math.round(lthr * p);
  return {
    Z1: [0, pct(0.85)],
    Z2: [pct(0.85), pct(0.91)],
    Z3: [pct(0.92), pct(0.95)],
    Z4: [pct(0.96), lthr],
    Z5: [lthr, 999],
  };
}
