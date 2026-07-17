/**
 * TrainIQ — Incertidumbre del ETP
 * ============================================================================
 * LA DISTINCIÓN QUE ESTO RESUELVE
 * ----------------------------------------------------------------------------
 * El fisiólogo, al preguntarle si el ETP de 6:10 era el umbral real:
 *
 *   «No creo que 6:10 sea tu umbral fisiológico real. Sí creo que es una
 *    estimación correcta desde el punto de vista estadístico, dada la evidencia
 *    que hoy tiene el motor. Esa diferencia es muy importante.»
 *
 * Y su punto sobre el R²:
 *
 *   «R² responde a una sola pregunta: ¿los puntos que estoy usando se ajustan
 *    bien a una recta? No responde a: ¿son máximos? ¿son recientes? ¿son
 *    independientes? ¿representan la capacidad actual?
 *
 *    R² mide PRECISIÓN MATEMÁTICA, no VALIDEZ FISIOLÓGICA.»
 *
 * Por eso el intervalo NO puede salir del ajuste. Con r²=1.00 el intervalo
 * estadístico sería casi cero — y sabemos que la incertidumbre real es enorme.
 * Mentiría.
 *
 * ----------------------------------------------------------------------------
 * TRES CAPAS DE INCERTIDUMBRE
 * ----------------------------------------------------------------------------
 *   1. AJUSTE MATEMÁTICO      -> r², RMSE. (Ya lo tenemos en cs.ts)
 *   2. CALIDAD DE LA EVIDENCIA -> Evidence Confidence. De aquí sale el INTERVALO.
 *   3. RIESGO DE SESGO         -> banderas informativas. NO modifica el ETP.
 *
 * En nuestro caso: ajuste impecable (r²=1.00), evidencia pobre (C=0.21), y
 * riesgo de sesgo alto (todos los esfuerzos submáximos). Las tres cosas a la
 * vez, y son compatibles.
 */

import { CriticalSpeedFit } from "./cs";

// ============================================================================
// 1. EL INTERVALO — incertidumbre epistemológica
// ============================================================================

/**
 *   σ(C) = σmax · (1 − C)^γ
 *
 * Constantes del fisiólogo. Con γ=1.5 la incertidumbre crece rápido cuando la
 * confianza cae, pero se aplana cerca de C=1.
 *
 * NOTA sobre la calibración: la tabla que dio como ejemplo (C=0.8→±7, 0.6→±14,
 * 0.4→±23, 0.2→±32) NO se reproduce exactamente con esta fórmula — ningún σmax
 * la ajusta con γ=1.5. Sus números eran orientativos; la FÓRMULA es la
 * especificación. Con σmax=40, γ=1.5 sale:
 *
 *   C=1.0 -> ±0    C=0.8 -> ±4    C=0.6 -> ±10
 *   C=0.4 -> ±19   C=0.2 -> ±29
 *
 * Algo más estrecho que su tabla, pero fiel a lo que escribió. Si con datos
 * reales resulta demasiado optimista, se sube σmax — es un parámetro, no una
 * ley. (Su propio principio: "la fisiología define la estructura, los datos
 * calibran los parámetros".)
 */
export const SIGMA_MAX_SEG_KM = 40;
export const GAMMA = 1.5;

/**
 * Error esperado del ETP, en s/km. SIMÉTRICO a propósito.
 *
 * El fisiólogo detectó que, en nuestro caso concreto, el sesgo NO es simétrico:
 * todos los esfuerzos son submáximos, así que la CS estimada tiende a ser
 * demasiado LENTA, nunca demasiado rápida. Pero fue explícito:
 *
 *   «¿Debería implementarse? No. Yo NO lo implementaría, porque introduces un
 *    sesgo subjetivo. El motor debe ser objetivo.»
 *
 * En su lugar, ese sesgo se comunica con BANDERAS (ver más abajo), no torciendo
 * el intervalo.
 */
export function errorEsperado(confidence: number): number {
  const c = Math.max(0, Math.min(1, confidence));
  return Math.round(SIGMA_MAX_SEG_KM * Math.pow(1 - c, GAMMA));
}

export interface RangoETP {
  central: number;        // s/km
  min: number;            // s/km (más rápido)
  max: number;            // s/km (más lento)
  sigmaSegKm: number;
  /** Etiqueta de la confianza, en palabras. */
  nivel: "alta" | "media" | "baja" | "muy baja";
}

export function rangoETP(etpSegKm: number, confidence: number): RangoETP {
  const s = errorEsperado(confidence);
  return {
    central: etpSegKm,
    min: etpSegKm - s,
    max: etpSegKm + s,
    sigmaSegKm: s,
    nivel: confidence >= 0.70 ? "alta"
         : confidence >= 0.50 ? "media"
         : confidence >= 0.30 ? "baja"
         : "muy baja",
  };
}

// ============================================================================
// 2. BANDERAS DE RIESGO DE SESGO
// ============================================================================

/**
 * El motor NO modifica el ETP por estas banderas. Solo informa.
 *
 *   «No modificaría automáticamente el ETP. Solo informaría del riesgo.»
 *
 * Cada bandera responde a una pregunta que el r² no puede responder.
 */
export type TipoBandera =
  | "intensidad_insuficiente"    // FC máxima observada < 85% FCmáx
  | "sin_esfuerzo_largo"         // ningún esfuerzo > 20 min
  | "baja_independencia"         // todo viene de la misma actividad
  | "evidencia_antigua";         // la evidencia dominante tiene > 60 días

export interface Bandera {
  tipo: TipoBandera;
  /** Qué significa, en lenguaje del atleta. */
  mensaje: string;
  /** Hacia dónde sesga la estimación, si se sabe. */
  direccion: "infraestima" | "sobreestima" | "desconocida";
}

export const UMBRAL_FC_MAXIMA = 0.85;
export const DURACION_MLSS_MIN_S = 20 * 60;
export const MIN_ACTIVIDADES_INDEP = 2;
export const DIAS_EVIDENCIA_ANTIGUA = 60;

/**
 * Detecta los riesgos de sesgo del ajuste actual.
 *
 * `edadEfectivaDias` viene del cálculo de confianza (recencia ponderada por
 * información fisiológica), no de la fecha del esfuerzo más reciente.
 */
export function detectarBanderas(
  fit: CriticalSpeedFit,
  fcMax: number | null,
  edadEfectivaDias: number | null,
): Bandera[] {
  const banderas: Bandera[] = [];

  // 1. ¿Los esfuerzos fueron realmente máximos?
  //    El sesgo aquí tiene dirección conocida: una recta ajustada sobre
  //    esfuerzos submáximos desplaza la CS hacia abajo. Siempre.
  if (fcMax && fit.fcMediaPonderada) {
    const frac = fit.fcMediaPonderada / fcMax;
    if (frac < UMBRAL_FC_MAXIMA) {
      banderas.push({
        tipo: "intensidad_insuficiente",
        mensaje: `Tus mejores esfuerzos se corrieron al ${Math.round(frac * 100)}% de tu frecuencia ` +
          "cardíaca máxima. Un modelo ajustado sobre esfuerzos submáximos tiende a subestimar el umbral: " +
          "tu ritmo real probablemente sea más rápido que esta estimación.",
        direccion: "infraestima",
      });
    }
  }

  // 2. ¿Hay algún esfuerzo lo bastante largo para hablar del MLSS?
  const masLargo = Math.max(...fit.esfuerzos.map((e) => e.duracionS), 0);
  if (masLargo < DURACION_MLSS_MIN_S) {
    banderas.push({
      tipo: "sin_esfuerzo_largo",
      mensaje: `Tu esfuerzo sostenido más largo fue de ${Math.round(masLargo / 60)} minutos. ` +
        "El umbral se define por lo que puedes sostener durante mucho tiempo, así que hace falta " +
        "algún esfuerzo continuo de 20 minutos o más.",
      direccion: "desconocida",
    });
  }

  // 3. ¿La evidencia es independiente?
  //    Los mejores esfuerzos de 5, 8, 12, 20 y 30 min de una misma carrera no
  //    son cinco observaciones: son una, vista a distintas escalas.
  if (fit.nActividades <= MIN_ACTIVIDADES_INDEP) {
    banderas.push({
      tipo: "baja_independencia",
      mensaje: `Casi toda la evidencia viene de ${fit.nActividades === 1 ? "una sola actividad" : "dos actividades"}. ` +
        "Los esfuerzos de distintas duraciones que salen de la misma sesión no son observaciones " +
        "independientes: describen un mismo día, no tu capacidad general.",
      direccion: "desconocida",
    });
  }

  // 4. ¿La evidencia es actual?
  if (edadEfectivaDias !== null && edadEfectivaDias > DIAS_EVIDENCIA_ANTIGUA) {
    banderas.push({
      tipo: "evidencia_antigua",
      mensaje: `La evidencia que sostiene esta estimación tiene unos ${Math.round(edadEfectivaDias)} días. ` +
        "Tu forma pudo cambiar desde entonces, en cualquier dirección.",
      direccion: "desconocida",
    });
  }

  return banderas;
}

// ============================================================================
// 3. EL RESUMEN COMPLETO — las tres capas juntas
// ============================================================================

export interface Incertidumbre {
  rango: RangoETP;
  banderas: Bandera[];
  /** Nivel de riesgo global de sesgo. */
  riesgoSesgo: "alto" | "medio" | "bajo";
  /** Explicación honesta de las tres capas. */
  explicacion: string;
}

export function evaluarIncertidumbre(
  etpSegKm: number,
  confidence: number,
  fit: CriticalSpeedFit,
  fcMax: number | null,
  edadEfectivaDias: number | null,
): Incertidumbre {
  const rango = rangoETP(etpSegKm, confidence);
  const banderas = detectarBanderas(fit, fcMax, edadEfectivaDias);

  // El riesgo de sesgo NO es la confianza. Un ajuste puede tener confianza
  // media y riesgo alto si todos los esfuerzos son submáximos.
  const hayDireccional = banderas.some((b) => b.direccion !== "desconocida");
  const riesgoSesgo = banderas.length >= 3 || hayDireccional ? "alto"
                    : banderas.length >= 1 ? "medio" : "bajo";

  const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;

  // Las tres capas, dichas por separado. Pueden ser contradictorias, y eso es
  // información: el ajuste puede ser impecable y la estimación poco fiable.
  const partes: string[] = [];
  partes.push(`El modelo ajusta ${fit.r2 >= 0.99 ? "de forma impecable" : "razonablemente"} (r² = ${fit.r2.toFixed(2)}), ` +
    "pero eso solo significa que tus esfuerzos siguen una recta — no que describan tu capacidad máxima.");

  if (rango.sigmaSegKm > 0) {
    partes.push(`Con la evidencia disponible, tu umbral está probablemente entre ` +
      `${fmt(rango.min)} y ${fmt(rango.max)}/km.`);
  }

  return {
    rango, banderas, riesgoSesgo,
    explicacion: partes.join(" "),
  };
}