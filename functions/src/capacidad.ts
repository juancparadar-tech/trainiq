/**
 * Threshold — Capacidad Demostrada (Demonstrated Capacity)
 * ============================================================================
 * EL PROBLEMA QUE RESUELVE
 * ----------------------------------------------------------------------------
 * El motor prescribía una tirada de 32 minutos a un atleta que acababa de correr
 * 17 km controlados. Eso es absurdo, y lo detectó el fisiólogo comparando el
 * plan contra los datos de Garmin:
 *
 *   «El motor pondera mucho el estado de carga (CTL, ATL, TSB) y la
 *    incertidumbre del ETP, pero poco la EVIDENCIA FUNCIONAL. Un atleta que hace
 *    17 km de forma controlada y termina sin deriva cardíaca excesiva ha
 *    demostrado que puede tolerar ese volumen, aunque su CTL sea bajo. Esa
 *    evidencia debería actuar como un LÍMITE INFERIOR para la planificación.»
 *
 * Su diagnóstico: el motor era ~20% más conservador de lo necesario.
 *
 * ----------------------------------------------------------------------------
 * DEMONSTRATED CAPACITY SCORE (DCS)
 * ----------------------------------------------------------------------------
 *      DCS = Duración × Calidad × Recencia
 *
 * NO es "la tirada más larga". Una tirada puede haber sido una heroicidad
 * aislada o un entrenamiento perfectamente controlado. El DCS distingue.
 *
 *   Duración = √(minutos / 60)
 *     No lineal a propósito: una tirada de 2 h no debe pesar cuatro veces más
 *     que una de 60 min.  30min=0.71 · 60min=1.00 · 90min=1.22
 *
 *   Calidad = 0.5·Execution + 0.3·Stability + 0.2·Readiness_del_día
 *
 *   Recencia = e^(−edad/28)
 *     Decaimiento exponencial, no ventana rígida. 14 días pesan muchísimo,
 *     28 todavía importan, 60 aportan poco, 90 desaparecen. Sin discontinuidades.
 *
 * El entrenamiento con MAYOR DCS marca la referencia de volumen.
 *
 * ----------------------------------------------------------------------------
 * LA DERIVA CARDÍACA MATA LA REFERENCIA
 * ----------------------------------------------------------------------------
 *   «Una tirada de 17 km con deriva del 12% no desaparece, pero deja de ser la
 *    referencia del motor. Porque entonces no estás midiendo capacidad
 *    sostenible: estás midiendo sufrimiento.»
 */

import { Sesion } from "./sesiones";
import { interpolar, Curva } from "./evidenceScore";

// ============================================================================
// CONSTANTES (del fisiólogo)
// ============================================================================

/** Constante de tiempo del decaimiento. ~1 mes de media vida. */
export const TAU_RECENCIA_DIAS = 28;

/** Pesos de la calidad. */
export const PESO_EXECUTION = 0.5;
export const PESO_STABILITY = 0.3;
export const PESO_READINESS = 0.2;

/**
 * Penalización por deriva cardíaca. Curva, no corte.
 * Una tirada con deriva 12% conserva un 10% de su valor: no desaparece, pero
 * deja de gobernar el motor.
 */
export const CURVA_DERIVA_DCS: Curva = [
  [3, 1.00], [4, 0.95], [5, 0.90], [6, 0.80],
  [7, 0.65], [8, 0.50], [10, 0.25], [12, 0.10],
];

/**
 * La tirada larga nunca baja del 70-80% de la capacidad demostrada.
 *
 *   «Demostró 17 km -> el motor puede mandar 12-14 km aunque el CTL esté bajo.
 *    Nunca 5 km. Eso rompe el principio de especificidad.»
 *
 * Usamos 0.70: el extremo conservador del rango que dio, porque el readiness
 * ya recorta por encima de esto.
 */
export const FRACCION_MINIMA_VOLUMEN = 0.70;

// ============================================================================
// TIPOS
// ============================================================================

export interface CandidataDCS {
  fecha: string;
  duracionMin: number;
  distanciaKm: number;
  dcs: number;
  /** Componentes, para auditar. */
  duracionScore: number;
  calidadScore: number;
  recenciaScore: number;
  derivaPenalizacion: number;
}

export interface CapacidadDemostrada {
  /** La sesión con mayor DCS. null si no hay evidencia. */
  referencia: CandidataDCS | null;
  /** Duración mínima que el motor NO debe bajar para la tirada larga (min). */
  volumenMinimoMin: number | null;
  /** Todas las candidatas, ordenadas por DCS. Para el ledger y la auditoría. */
  candidatas: CandidataDCS[];
  /** Explicación honesta. */
  explicacion: string;
}

// ============================================================================
// LOS TRES COMPONENTES
// ============================================================================

/** √(minutos/60). Una tirada de 2h no vale 4 veces una de 60'. */
export function duracionScore(minutos: number): number {
  return Math.sqrt(Math.max(minutos, 0) / 60);
}

/** e^(−edad/28). Sin ventanas: decaimiento continuo. */
export function recenciaScore(edadDias: number): number {
  return Math.exp(-Math.max(edadDias, 0) / TAU_RECENCIA_DIAS);
}

/** Penalización por deriva. Curva continua, coherente con el resto del motor. */
export function penalizacionDeriva(derivaFraccion: number | null): number {
  if (derivaFraccion === null) return 0.70;   // sin FC: no podemos verificar
  return interpolar(CURVA_DERIVA_DCS, Math.max(0, derivaFraccion * 100));
}

/**
 * Calidad = 0.5·Execution + 0.3·Stability + 0.2·Readiness, penalizada por deriva.
 *
 * La deriva entra dos veces a propósito: dentro de Stability (que ya la usa) y
 * como penalización explícita. Es la señal más importante para decidir si un
 * esfuerzo demuestra capacidad o solo demuestra aguante.
 */
export function calidadScore(
  execution: number | null,
  stability: number | null,
  readinessDelDia: number | null,
  derivaFraccion: number | null,
): number {
  let suma = 0, peso = 0;
  if (execution !== null) { suma += (execution / 100) * PESO_EXECUTION; peso += PESO_EXECUTION; }
  if (stability !== null) { suma += (stability / 100) * PESO_STABILITY; peso += PESO_STABILITY; }
  if (readinessDelDia !== null) { suma += (readinessDelDia / 100) * PESO_READINESS; peso += PESO_READINESS; }
  const base = peso > 0 ? suma / peso : 0.5;
  return base * penalizacionDeriva(derivaFraccion);
}

// ============================================================================
// EL CÁLCULO
// ============================================================================

const fmtKm = (km: number) => km >= 10 ? km.toFixed(0) : km.toFixed(1);

/**
 * Calcula la capacidad demostrada del atleta.
 *
 * `actividadesExtra`: carreras que no se emparejaron con ninguna sesión (las
 * huérfanas). Cuentan igual: el atleta las corrió. De hecho, en nuestro caso la
 * referencia era justo una de ellas — la tirada de 17 km del domingo.
 */
export function calcularCapacidadDemostrada(
  sesiones: Sesion[],
  hoy: string,
  extras: Array<{ fecha: string; duracionMin: number; distanciaKm: number;
                  deriva: number | null; execution: number | null }> = [],
): CapacidadDemostrada {
  const dias = (f: string) =>
    (new Date(hoy + "T12:00:00Z").getTime() - new Date(f + "T12:00:00Z").getTime()) / 86400000;

  const candidatas: CandidataDCS[] = [];

  // 1. Sesiones ejecutadas con análisis
  for (const s of sesiones) {
    if (s.estado !== "ejecutada" || !s.ejecucion) continue;
    const a = s.analisis;
    const durMin = s.ejecucion.movingTimeS / 60;
    if (durMin < 20) continue;   // menos de 20 min no demuestra capacidad de volumen

    const edad = dias(s.ejecucion.fechaReal);
    if (edad > 120) continue;    // más allá, la recencia lo hace irrelevante

    const dur = duracionScore(durMin);
    const cal = calidadScore(
      a?.executionQuality ?? null,
      a?.evidenceScore ?? null,        // el evidenceScore ya incorpora estabilidad
      s.prescripcion.readinessUsado,
      a?.derivaCardiaca ?? null,
    );
    const rec = recenciaScore(edad);

    candidatas.push({
      fecha: s.ejecucion.fechaReal,
      duracionMin: Math.round(durMin),
      distanciaKm: Math.round((s.ejecucion.distanciaM / 1000) * 10) / 10,
      dcs: Math.round(dur * cal * rec * 1000) / 1000,
      duracionScore: Math.round(dur * 100) / 100,
      calidadScore: Math.round(cal * 100) / 100,
      recenciaScore: Math.round(rec * 100) / 100,
      derivaPenalizacion: Math.round(penalizacionDeriva(a?.derivaCardiaca ?? null) * 100) / 100,
    });
  }

  // 2. Actividades huérfanas: el atleta las corrió, cuentan igual.
  for (const e of extras) {
    if (e.duracionMin < 20) continue;
    const edad = dias(e.fecha);
    if (edad > 120) continue;

    const dur = duracionScore(e.duracionMin);
    const cal = calidadScore(e.execution, null, null, e.deriva);
    const rec = recenciaScore(edad);

    candidatas.push({
      fecha: e.fecha,
      duracionMin: Math.round(e.duracionMin),
      distanciaKm: Math.round(e.distanciaKm * 10) / 10,
      dcs: Math.round(dur * cal * rec * 1000) / 1000,
      duracionScore: Math.round(dur * 100) / 100,
      calidadScore: Math.round(cal * 100) / 100,
      recenciaScore: Math.round(rec * 100) / 100,
      derivaPenalizacion: Math.round(penalizacionDeriva(e.deriva) * 100) / 100,
    });
  }

  candidatas.sort((a, b) => b.dcs - a.dcs);

  if (candidatas.length === 0) {
    return {
      referencia: null, volumenMinimoMin: null, candidatas: [],
      explicacion: "Todavía no hay esfuerzos recientes que demuestren tu capacidad de volumen.",
    };
  }

  const ref = candidatas[0];
  const minimo = Math.round(ref.duracionMin * FRACCION_MINIMA_VOLUMEN);

  return {
    referencia: ref,
    volumenMinimoMin: minimo,
    candidatas: candidatas.slice(0, 5),
    explicacion: `Tu esfuerzo más informativo reciente: ${ref.duracionMin} min · ${fmtKm(ref.distanciaKm)} km ` +
      `(${ref.fecha}). Demostraste que toleras ese volumen, así que el motor no baja tu tirada larga ` +
      `de ${minimo} min aunque tu base aeróbica sea baja.`,
  };
}

// ============================================================================
// PRESCRIPCIÓN GRADUAL POR CONFIANZA
// ============================================================================

/**
 * Cómo se prescribe un entreno según la confianza en el ETP.
 *
 * EL CONFLICTO QUE ESTO RESUELVE (lo detectó el fisiólogo):
 *
 *   «El motor dice "no estoy seguro de tu umbral" (21%), pero luego prescribe
 *    6:10/km como si lo estuviera. Cuando Confidence <40%, el entrenamiento no
 *    debería depender tanto del ritmo, sino de RPE, FC y duración.»
 *
 * Tenía razón: predicábamos honestidad sobre la incertidumbre y luego dábamos
 * ritmos exactos. Contradictorio.
 *
 * Pero NO con un corte duro — ya hemos ido eliminando umbrales de todo Threshold:
 *
 *   Confidence > 70%   -> ritmo
 *   50-70%             -> ritmo principal + FC como límite superior
 *   30-50%             -> FC + RPE; el ritmo solo como referencia
 *   < 30%              -> solo RPE, FC y duración
 *
 * La transición es continua: el ritmo no desaparece, pierde peso.
 */
export type ModoPrescripcion = "ritmo" | "ritmo_con_fc" | "fc_rpe" | "solo_fc_rpe";

export interface Prescripcion {
  modo: ModoPrescripcion;
  /** ¿Se muestra un ritmo objetivo? */
  mostrarRitmo: boolean;
  /** ¿El ritmo es la referencia principal, o solo orientativo? */
  ritmoPrincipal: boolean;
  /** ¿Se muestra un rango de FC? */
  mostrarFC: boolean;
  /** ¿La FC es un límite superior o el objetivo? */
  fcEsLimite: boolean;
  /** ¿Se muestra RPE? */
  mostrarRPE: boolean;
  /** Explicación de por qué se prescribe así. */
  nota: string;
}

export function modoPorConfianza(confidence: number): Prescripcion {
  if (confidence > 0.70) {
    return {
      modo: "ritmo", mostrarRitmo: true, ritmoPrincipal: true,
      mostrarFC: true, fcEsLimite: false, mostrarRPE: false,
      nota: "",
    };
  }
  if (confidence > 0.50) {
    return {
      modo: "ritmo_con_fc", mostrarRitmo: true, ritmoPrincipal: true,
      mostrarFC: true, fcEsLimite: true, mostrarRPE: false,
      nota: "Sigue el ritmo, pero no dejes que tu frecuencia cardíaca pase del límite.",
    };
  }
  if (confidence > 0.30) {
    return {
      modo: "fc_rpe", mostrarRitmo: true, ritmoPrincipal: false,
      mostrarFC: true, fcEsLimite: false, mostrarRPE: true,
      nota: "Guíate por tu frecuencia cardíaca y tu esfuerzo percibido. El ritmo es solo una referencia: " +
            "el motor todavía no conoce bien tu umbral.",
    };
  }
  return {
    modo: "solo_fc_rpe", mostrarRitmo: false, ritmoPrincipal: false,
    mostrarFC: true, fcEsLimite: false, mostrarRPE: true,
    nota: "El motor conoce muy poco tu umbral, así que no te da un ritmo: sería falsa precisión. " +
          "Guíate por tu frecuencia cardíaca y tu esfuerzo percibido.",
  };
}

/** RPE objetivo por familia de entrenamiento (escala 1-10). */
export const RPE_POR_FAMILIA: Record<string, string> = {
  facil: "3-4",
  largo: "4-5",
  tempo: "7",
  intervalos: "8-9",
  cuestas: "8",
  test: "9-10",
};