/**
 * Threshold — Tiempo objetivo estimado
 * ============================================================================
 * Cuando el atleta configura una carrera sin poner tiempo meta, el motor
 * necesita uno igual: sin tiempo objetivo, `perfilEvento.ts` no puede derivar
 * la exigencia de tres de los siete ejes (durabilidad, resistFatiga,
 * velocidad — ver `capacidadRequerida`), y el atleta no puede ver cobertura
 * del objetivo.
 *
 * DOS FUENTES, EN ORDEN DE PREFERENCIA (decisión de producto, ago 2026):
 *
 *   1. UMBRAL MEDIDO (ETP). Ya vivía en perfilEvento.ts (`tiempoPropuesto`):
 *      tiempo = umbralSegPorKm × factor de distancia × km. Es la fuente
 *      preferida porque el ETP ya incorpora evidencia longitudinal con
 *      confianza explícita — no es una sola carrera aislada.
 *
 *   2. MEJOR ESFUERZO A DISTANCIA ESTÁNDAR RECIENTE, proyectado con RIEGEL.
 *      Solo si no hay umbral. Busca el mejor esfuerzo del atleta a una
 *      distancia estándar (5K/10K/15K/21K/30K/42K, reusando el mismo
 *      catálogo de `evidencia.ts`) en una ventana de al menos 30 días, y lo
 *      proyecta a la distancia objetivo con la fórmula de Riegel:
 *
 *          T2 = T1 × (D2 / D1)^1.06
 *
 *      [INGENIERÍA — Riegel, 1977, exponente 1.06]: es el estándar de la
 *      industria y el punto de partida razonable, pero el exponente es un
 *      promedio poblacional, no algo medido de los atletas de Threshold.
 *      Pendiente de calibrar con datos reales cuando haya cohorte suficiente
 *      (atletas con ETP medido Y una carrera real, para comparar la
 *      proyección de Riegel contra lo que el ETP dice que deberían correr).
 *
 * NO usa el clasificador completo de `evidencia.ts` (`clasificar()`): ese
 * necesita el stream crudo (GPS+FC) para calcular raceConfidence, deriva,
 * etc. — apropiado para mover el ETP, demasiado caro para proponer un
 * tiempo objetivo. Aquí basta con la distancia y el tiempo del resumen de
 * la actividad (ya persistidos), usando el mismo catálogo de distancias
 * estándar para no duplicar esa tabla.
 */

import { DISTANCIAS_ESTANDAR } from "./evidencia";

// ============================================================================
// RIEGEL
// ============================================================================

/** Exponente de fatiga de Riegel (1977). [INGENIERÍA, pendiente de calibrar]. */
export const RIEGEL_EXPONENTE = 1.06;

/**
 * Proyecta un tiempo conocido (T1, a distancia D1) a otra distancia D2.
 * T2 = T1 × (D2/D1)^1.06
 */
export function proyectarRiegel(tiempoS: number, distDesdeM: number, distHastaM: number): number {
  return tiempoS * Math.pow(distHastaM / distDesdeM, RIEGEL_EXPONENTE);
}

// ============================================================================
// MEJOR ESFUERZO A DISTANCIA ESTÁNDAR
// ============================================================================

export interface EsfuerzoResumen {
  fecha: string;        // YYYY-MM-DD
  distanciaM: number;
  movingTimeS: number;
}

export interface MejorEsfuerzoEstandar {
  fecha: string;
  distanciaNombre: string;
  distanciaEstandarM: number;   // la distancia oficial más cercana (10000, no 9950)
  distanciaRealM: number;
  tiempoS: number;
  paceSegKm: number;
  edadDias: number;
}

/** Mínimo de días de historial que debe cubrir la ventana para intentar esto. */
export const VENTANA_MINIMA_DIAS = 30;
/** Ventana de búsqueda por defecto: bastante amplia para encontrar una carrera reciente. */
export const VENTANA_BUSQUEDA_DIAS_DEFAULT = 120;

/**
 * Busca el mejor (más rápido) esfuerzo a una distancia estándar concreta,
 * dentro de la ventana. Reusa `DISTANCIAS_ESTANDAR` de evidencia.ts: una
 * sola fuente de verdad para qué cuenta como "5K", "10K", etc. y con qué
 * tolerancia. No compara paces ENTRE distancias distintas — un 5K siempre
 * se corre más rápido que un 10K, así que mezclarlos no dice cuál es "mejor".
 */
export function mejorEsfuerzoADistancia(
  actividades: EsfuerzoResumen[],
  distanciaNombre: string,
  hoyMs: number = Date.now(),
  ventanaDias: number = VENTANA_BUSQUEDA_DIAS_DEFAULT,
): MejorEsfuerzoEstandar | null {
  const dias = (f: string) => (hoyMs - new Date(f + "T12:00:00").getTime()) / 86400000;
  const def = DISTANCIAS_ESTANDAR.find((d) => d.nombre === distanciaNombre);
  if (!def) return null;

  let mejor: MejorEsfuerzoEstandar | null = null;
  for (const a of actividades) {
    const edad = dias(a.fecha);
    if (edad < 0 || edad > ventanaDias) continue;
    if (!a.distanciaM || !a.movingTimeS) continue;
    if (Math.abs(a.distanciaM - def.m) > def.tolM) continue;

    const paceSegKm = a.movingTimeS / (a.distanciaM / 1000);
    if (!mejor || a.movingTimeS < mejor.tiempoS) {
      mejor = {
        fecha: a.fecha,
        distanciaNombre: def.nombre,
        distanciaEstandarM: def.m,
        distanciaRealM: a.distanciaM,
        tiempoS: a.movingTimeS,
        paceSegKm: Math.round(paceSegKm),
        edadDias: Math.round(edad),
      };
    }
  }
  return mejor;
}

/**
 * Orden de preferencia cuando se busca una referencia para proyectar con
 * Riegel: 10K primero (pedido explícitamente — ni tan corto que el error
 * anaeróbico domine, ni tan largo que dependa de la nutrición/pacing de una
 * maratón), y solo si no hay, se prueba con las demás distancias estándar,
 * de la más cercana a 10K hacia afuera.
 */
const ORDEN_PREFERENCIA = ["10K", "15K", "5K", "Media maratón", "30K", "Maratón"];

/** Busca el mejor esfuerzo estándar disponible, prefiriendo el 10K. */
export function mejorEsfuerzoEstandar(
  actividades: EsfuerzoResumen[],
  hoyMs: number = Date.now(),
  ventanaDias: number = VENTANA_BUSQUEDA_DIAS_DEFAULT,
): MejorEsfuerzoEstandar | null {
  for (const nombre of ORDEN_PREFERENCIA) {
    const m = mejorEsfuerzoADistancia(actividades, nombre, hoyMs, ventanaDias);
    if (m) return m;
  }
  return null;
}

// ============================================================================
// ORQUESTADOR
// ============================================================================

export interface TiempoObjetivoEstimado {
  tiempoMin: number;
  fuente: "umbral" | "riegel";
  /** Explicación honesta para el atleta / el coach. */
  razon: string;
}

/**
 * Estima el tiempo objetivo cuando el atleta no puso uno.
 *
 * Prioridad: umbral medido > mejor esfuerzo estándar reciente (Riegel) > null.
 * Nunca inventa un tiempo sin ninguna de las dos fuentes: es preferible no
 * proponer nada a proponer un número sin respaldo.
 */
export function estimarTiempoObjetivo(params: {
  distanciaObjetivoM: number;
  umbralSegPorKm?: number | null;
  factorRitmoUmbral?: number;             // ya calculado por el llamador (perfilEvento.ts)
  actividades?: EsfuerzoResumen[];
  hoyMs?: number;
}): TiempoObjetivoEstimado | null {
  const { distanciaObjetivoM, umbralSegPorKm, factorRitmoUmbral, actividades, hoyMs } = params;

  if (umbralSegPorKm && umbralSegPorKm > 0) {
    const factor = factorRitmoUmbral ?? 1.06;
    const tiempoMin = Math.round((umbralSegPorKm * factor * (distanciaObjetivoM / 1000)) / 60);
    return {
      tiempoMin, fuente: "umbral",
      razon: `Estimado desde tu umbral medido (${umbralSegPorKm} s/km).`,
    };
  }

  if (actividades && actividades.length) {
    const mejor = mejorEsfuerzoEstandar(actividades, hoyMs);
    if (mejor) {
      const tiempoS = proyectarRiegel(mejor.tiempoS, mejor.distanciaEstandarM, distanciaObjetivoM);
      return {
        tiempoMin: Math.round(tiempoS / 60),
        fuente: "riegel",
        razon: `Estimado desde tu mejor ${mejor.distanciaNombre} de los últimos ${mejor.edadDias} días ` +
          `(${Math.floor(mejor.tiempoS / 60)}:${String(Math.round(mejor.tiempoS % 60)).padStart(2, "0")}), ` +
          `proyectado con la fórmula de Riegel. Es una estimación provisional: se reemplaza en cuanto ` +
          `el motor mida tu umbral real.`,
      };
    }
  }

  return null;
}
