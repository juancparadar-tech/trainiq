/**
 * Threshold — Incertidumbre del ETP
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
  | "evidencia_antigua"          // la evidencia dominante tiene > 60 días
  | "divergencia_externa"        // una fuente externa (Intervals/Garmin) diverge del ETP
  | "divergencia_fc_ritmo";      // la FC real diverge de la esperada para el ritmo prescrito

export interface Bandera {
  tipo: TipoBandera;
  /** Qué significa, en lenguaje del atleta. */
  mensaje: string;
  /** Hacia dónde sesga la estimación, si se sabe. */
  direccion: "infraestima" | "sobreestima" | "desconocida";
  // --- Campos opcionales, solo para votos de fuentes externas (punto 5) ---
  /** Qué fuente emitió el voto. */
  fuente?: "intervals_threshold" | "garmin_lt" | "race" | "fc_ritmo_interno";
  /** Fuerza del voto (0-1) = peso_fuente x f(delta). Spec del coach: voto ponderado, no binario. */
  fuerza?: number;
  /** Divergencia observada respecto al ETP, en s/km (con signo: + = ETP mas lento = infraestima). */
  deltaSegKm?: number;
}

/**
 * Punto 5 (coach): CUALQUIER bandera direccional de infraestimación activa
 * la estrategia degradada de prescripción -- el voto externo de
 * Intervals/Garmin puede generarla por sí solo, no solo reforzar la interna
 * por FC. "Las sospechas generan votos."
 *
 * ÚNICA fuente de esta decisión (ago 2026): antes vivía copiada a mano en
 * computeStateCore y generatePlan (index.ts), y las dos copias divergieron
 * -- una traía "divergencia_fc_ritmo" y la otra no, así que un atleta cuyo
 * único voto de sesgo viniera de esa bandera arrancaba su plan sin la
 * degradación de estrategia en una ruta, pero sí en la otra. Mismo bug que
 * ya rompió zonas cuatro veces (ver lib/ritmoZona.ts): lógica duplicada en
 * vez de importada.
 */
export function sesgoInfraestimacionDe(banderas: Bandera[] | null | undefined): boolean {
  return (banderas ?? []).some((b) =>
    b?.direccion === "infraestima" &&
    (b?.tipo === "intensidad_insuficiente" || b?.tipo === "divergencia_externa" ||
     b?.tipo === "divergencia_fc_ritmo"));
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


// ============================================================================
// PUNTO 5 — BIAS VOTE de fuentes externas (Intervals / Garmin / carrera)
//
// Regla del coach (firmada): "Las sospechas generan votos; la evidencia cambia
// el modelo." Una fuente externa que diverge del ETP NUNCA modifica el ETP.
// Solo emite un voto direccional y ponderado que alimenta la Bias Confidence,
// la prioridad del test y la estrategia de prescripción. El ETP solo cambia
// cuando el Threshold Engine reúne evidencia fisiológica suficiente.
// ============================================================================

/**
 * Divergencia crítica en s/km: cuánto debe diferir una fuente externa del ETP
 * para que su voto cuente.
 *
 * V1 (ACTUAL): heurística temporal fija de 20 s/km. NO es una constante
 * fisiológica — es un punto de partida razonable y explicable.
 *
 * V2 (pendiente de firma del coach): función de la Prediction Quality. La
 * sensibilidad debe AUMENTAR cuando el modelo dice conocer bien al atleta:
 *   PQ > 80%  -> 10 s/km
 *   60-80%    -> 15 s/km
 *   40-60%    -> 20 s/km
 *   20-40%    -> 25 s/km
 *   < 20%     -> 30 s/km
 * Cuando se implemente, solo cambia el cuerpo de esta función; el resto del
 * sistema de votos no se toca.
 */
export function divergenciaCriticaSegKm(_predictionQuality: number): number {
  return 20; // V1 heurística temporal
}

/** Peso de cada fuente externa (w en Vote = w × f(Δ)). Valores provisionales. */
export const PESO_FUENTE_EXTERNA: Record<string, number> = {
  intervals_threshold: 0.8,  // Intervals calcula el umbral desde tus actividades
  garmin_lt: 0.74,           // LT del reloj
  race: 0.91,                // resultado de carrera: la evidencia más fuerte
};

/**
 * Emite un voto de sesgo cuando una fuente externa diverge del ETP más allá
 * del umbral crítico. Direccional (infra/sobre) y ponderado (0-1).
 *
 * @param etpSegKm       umbral actual del motor (s/km)
 * @param fuenteSegKm    umbral que reporta la fuente externa (s/km)
 * @param fuente         identificador de la fuente
 * @param predictionQuality  0-1, para el umbral crítico (V2)
 * @returns una Bandera "divergencia_externa", o null si no hay voto
 */
export function votoDivergenciaExterna(
  etpSegKm: number,
  fuenteSegKm: number,
  fuente: "intervals_threshold" | "garmin_lt" | "race",
  predictionQuality: number,
): Bandera | null {
  if (!etpSegKm || !fuenteSegKm || etpSegKm <= 0 || fuenteSegKm <= 0) return null;

  // Δ con signo: + = ETP más lento que la fuente = el motor INFRAESTIMA.
  const delta = etpSegKm - fuenteSegKm;
  const critico = divergenciaCriticaSegKm(predictionQuality);
  if (Math.abs(delta) < critico) return null; // divergencia dentro de lo esperable

  const direccion: "infraestima" | "sobreestima" =
    delta > 0 ? "infraestima" : "sobreestima";

  // f(Δ): satura suavemente. En el umbral crítico la fuerza parte de ~0.4 y
  // crece hasta 1.0 alrededor de +40 s/km por encima del crítico. Así 22 s/km
  // no pesa igual que 52 s/km (spec del coach).
  const w = PESO_FUENTE_EXTERNA[fuente] ?? 0.7;
  const fDelta = Math.min(1, (Math.abs(delta) - critico) / 40 + 0.4);
  const fuerza = Math.round(w * fDelta * 100) / 100;

  const fmtPace = (s: number) =>
    `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
  const nombreFuente = fuente === "intervals_threshold" ? "Intervals"
                     : fuente === "garmin_lt" ? "tu reloj"
                     : "tu última carrera";

  const mensaje = direccion === "infraestima"
    ? `Según ${nombreFuente}, tu umbral podría estar cerca de ${fmtPace(fuenteSegKm)}/km, ` +
      `más rápido que la estimación actual (${fmtPace(etpSegKm)}/km). Es una señal para ` +
      "recalibrar con un test, no una corrección automática del modelo."
    : `Según ${nombreFuente}, tu umbral podría ser más lento que la estimación actual ` +
      `(${fmtPace(etpSegKm)}/km). Conviene verificarlo con un esfuerzo controlado.`;

  return {
    tipo: "divergencia_externa",
    direccion,
    fuente,
    fuerza,
    deltaSegKm: Math.round(delta),
    mensaje,
  };
}

// ============================================================================
// FASE 3 — Voto de divergencia FC-ritmo (evidencia INTERNA).
//
// Regla del coach (misma que el voto externo): la divergencia NUNCA modifica el
// ETP. Solo emite un voto direccional y ponderado. Aquí la evidencia viene de
// los propios entrenos: si el atleta corre al ritmo prescrito pero su FC queda
// en otra zona, es señal de que el umbral podría haber cambiado.
//
//   FC real MÁS ALTA que la esperada  -> el ritmo costó más -> umbral real más
//     lento -> el ETP SOBREESTIMA (dice que puede ir más rápido de lo que
//     sostiene). Es "ritmo Z4 + FC Z5 = el umbral cuesta hoy" (doc §6, firmado).
//   FC real MÁS BAJA -> el ritmo fue fácil -> umbral real más rápido -> el ETP
//     INFRAESTIMA.
//
// SALVAGUARDA: solo vota con LTHR real. Con FCmáx provisional las zonas de FC
// son aproximadas y el coach fue explícito: sin evidencia de FC, guiar por
// RPE/ritmo, no calibrar con FC. Sin LTHR -> no hay voto.
// ============================================================================
/** Peso del voto interno FC-ritmo. Menor que una carrera (0.91) pero fiable
 * cuando hay LTHR: es evidencia repetida de los entrenos, no un test único. */
export const PESO_FC_RITMO = 0.65;

export function votoDivergenciaFCRitmo(
  zonaFCesperada: number,   // zona de FC prescrita para el ritmo (de guiaFC)
  zonaFCreal: number,       // zona de FC real de la sesión ejecutada
  hayLTHR: boolean,         // true = LTHR real; false = FCmáx provisional
  familia: string,          // el terreno adverso hace mentir al ritmo
  etpSegKm: number,         // solo para el mensaje
): Bandera | null {
  // Salvaguarda: sin LTHR real, la FC no calibra.
  if (!hayLTHR) return null;
  if (!zonaFCesperada || !zonaFCreal) return null;
  const deltaZonas = zonaFCreal - zonaFCesperada;
  // Dentro de la misma zona (o adyacente por ruido): no es señal.
  if (Math.abs(deltaZonas) < 1) return null;
  // FC más alta que la esperada -> umbral real más lento -> el ETP sobreestima.
  const direccion: "infraestima" | "sobreestima" =
    deltaZonas > 0 ? "sobreestima" : "infraestima";
  // En cuestas el ritmo miente (firmado): la divergencia viene del terreno, no
  // del umbral. El voto pesa mucho menos.
  const factorFamilia = familia === "cuestas" ? 0.3 : 1.0;
  // f(Δ): una zona de diferencia parte de ~0.65, dos o más satura a 1.0.
  const fDelta = Math.min(1, (Math.abs(deltaZonas) - 1) / 2 * 0.7 + 0.65);
  const fuerza = Math.round(PESO_FC_RITMO * fDelta * factorFamilia * 100) / 100;
  if (fuerza <= 0) return null;
  const fmtPace = (s: number) =>
    `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
  const mensaje = direccion === "sobreestima"
    ? `Tu frecuencia cardiaca en los entrenos está más alta de lo esperado para ` +
      `el ritmo objetivo (${etpSegKm ? fmtPace(etpSegKm) + "/km" : "actual"}). ` +
      "Puede que el umbral esté costando más estos días. Es señal para recalibrar " +
      "con un esfuerzo controlado, no un cambio automático del modelo."
    : `Tu frecuencia cardiaca está más baja de lo esperado para el ritmo objetivo. ` +
      "Podrías estar más en forma de lo que refleja la estimación. Conviene " +
      "confirmarlo con un test de umbral.";
  return {
    tipo: "divergencia_fc_ritmo",
    direccion,
    fuente: "fc_ritmo_interno",
    fuerza,
    mensaje,
  };
}
