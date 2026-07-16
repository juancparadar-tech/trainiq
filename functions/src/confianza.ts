/**
 * TrainIQ — Evidence Confidence
 * ============================================================================
 * QUÉ MIDE (y qué NO mide)
 * ----------------------------------------------------------------------------
 * NO se llama "Confidence" a secas, sino EVIDENCE CONFIDENCE, por indicación
 * expresa del fisiólogo. La diferencia es importante para el atleta:
 *
 *   "Confianza 45%" -> el usuario lee: "el algoritmo no funciona bien"
 *   "Confianza de la evidencia 45%" -> lee lo correcto: "hay poca evidencia
 *    para sostener esta estimación"
 *
 * El modelo puede ajustar perfecto (R² = 1.00) y aun así tener evidencia pobre,
 * si esa evidencia viene de una sola actividad, vieja, y de baja intensidad.
 * Eso es exactamente lo que le pasa a nuestro atleta de prueba.
 *
 * ----------------------------------------------------------------------------
 * FÓRMULA (validada por el fisiólogo)
 * ----------------------------------------------------------------------------
 *
 *      C = R × Q × S          donde       Q = Qbase × Ffc
 *
 *   R    = Recencia de la evidencia
 *   Q    = Calidad de la evidencia
 *     Qbase = calidad OBJETIVA del dato (CV del ritmo, paradas, GPS)
 *     Ffc   = calidad FISIOLÓGICA del esfuerzo (% de FCmáx)
 *   S    = Estabilidad interna del modelo (bondad del ajuste de CS)
 *
 * NOTA DE DISEÑO: la FC NO es un cuarto factor. Entra dentro de Q porque no
 * mide la capacidad del atleta, sino la calidad fisiológica del esfuerzo
 * observado. Un esfuerzo sostenido al 73% de FCmáx difícilmente representa la
 * capacidad máxima sostenible.
 *
 * NOTA SOBRE Q: no depende del tipo de entrenamiento. Depende solo de la
 * calidad objetiva del dato. Esto elimina la necesidad de un clasificador
 * tempo/carrera. Cuando ese clasificador exista, podrá subir ligeramente Q,
 * pero no es imprescindible.
 *
 * NOTA SOBRE S — FASE 1 (hoy): con una sola fuente (CS), S mide la estabilidad
 * INTERNA del ajuste (R², RMSE, residuos). No mide dispersión entre fuentes,
 * porque todavía no hay otras fuentes.
 * FASE 2 (futuro): cuando existan carrera, tempo y deriva cardíaca, S pasará a
 * medir la consistencia entre ellas. Es una evolución natural del motor.
 */

import { MejorEsfuerzo, CriticalSpeedFit } from "./cs";

// ============================================================================
// TABLAS DEL MÉTODO (auditables — el fisiólogo puede leerlas y corregirlas)
// ============================================================================

/** R — Recencia: días desde el esfuerzo más reciente usado en el ajuste. */
export const TABLA_RECENCIA: Array<{ maxDias: number; valor: number }> = [
  { maxDias: 14,       valor: 1.00 },
  { maxDias: 30,       valor: 0.90 },
  { maxDias: 60,       valor: 0.75 },
  { maxDias: 90,       valor: 0.60 },
  { maxDias: Infinity, valor: 0.40 },
];

/** Ffc — Calidad fisiológica del esfuerzo, según % de FCmáx. */
export const TABLA_FFC: Array<{ maxFrac: number; valor: number }> = [
  { maxFrac: 0.75,     valor: 0.60 },
  { maxFrac: 0.80,     valor: 0.75 },
  { maxFrac: 0.85,     valor: 0.90 },
  { maxFrac: Infinity, valor: 1.00 },
];

/** Ffc cuando no hay FC disponible. Conservador: no sabemos si fue intenso. */
export const FFC_DESCONOCIDA = 0.70;

/** S — Estabilidad interna del ajuste (Fase 1). */
export const RMSE_UMBRAL_SEG_KM = 2;   // s/km

// Qbase se decide con reglas escalonadas (ver qBase()).

// ============================================================================
// TIPOS
// ============================================================================

export interface DesgloseConfianza {
  /** Evidence Confidence final (0-1). */
  evidenceConfidence: number;

  // Factores, para que el atleta y el coach vean de dónde sale el número
  recencia: number;
  qBase: number;
  fFc: number;
  q: number;            // qBase × fFc
  estabilidad: number;

  // Insumos que produjeron esos factores (trazabilidad)
  diasDesdeUltimo: number;
  cvMedio: number | null;
  fraccionParadaMedia: number | null;
  gpsPobre: boolean;
  fcFraccionFcmax: number | null;
  r2: number;
  rmseSegKm: number | null;
  nActividades: number;

  /** Explicación en prosa, honesta, para mostrar al atleta. */
  razon: string;
  /** Qué hacer para mejorar la evidencia. */
  recomendacion: string;
}

// ============================================================================
// FACTORES
// ============================================================================

/** R — Recencia. */
export function recencia(diasDesdeUltimo: number): number {
  for (const t of TABLA_RECENCIA) if (diasDesdeUltimo <= t.maxDias) return t.valor;
  return 0.40;
}

/** Ffc — Calidad fisiológica: qué tan intenso fue el esfuerzo observado. */
export function factorFC(fcMediaPonderada: number | null, fcMax: number | null): number {
  if (!fcMediaPonderada || !fcMax || fcMax <= 0) return FFC_DESCONOCIDA;
  const frac = fcMediaPonderada / fcMax;
  for (const t of TABLA_FFC) if (frac < t.maxFrac) return t.valor;
  return 1.00;
}

/**
 * Qbase — Calidad OBJETIVA del dato. Reglas escalonadas: se exige que TODAS
 * las condiciones del escalón se cumplan para otorgar ese valor.
 *
 *   1.00  CV < 4%    · paradas < 2%   · GPS limpio
 *   0.90  CV 4-6%    · paradas < 5%   · GPS limpio
 *   0.75  CV 6-10%   · paradas 5-10%  · GPS aceptable
 *   0.50  CV > 10%   · GPS pobre      · muchas pausas
 */
export function qBase(cvMedio: number | null, fraccionParada: number | null, gpsPobre: boolean): number {
  if (gpsPobre) return 0.50;
  const cv = cvMedio ?? 1.0;              // sin dato -> asumir malo
  const par = fraccionParada ?? 1.0;

  if (cv < 0.04 && par < 0.02) return 1.00;
  if (cv < 0.06 && par < 0.05) return 0.90;
  if (cv < 0.10 && par < 0.10) return 0.75;
  return 0.50;
}

/**
 * S — Estabilidad interna del modelo (Fase 1).
 * Un ajuste que explica bien los datos y con residuos pequeños es estable.
 *
 *   R² > 0.99  y  RMSE < 2 s/km   -> 1.00
 *   R² > 0.97                     -> 0.90
 *   R² > 0.95                     -> 0.80
 *   R² <= 0.95                    -> el ajuste ya se rechazó en cs.ts
 */
export function estabilidadAjuste(r2: number, rmseSegKm: number | null): number {
  if (r2 > 0.99 && rmseSegKm !== null && rmseSegKm < RMSE_UMBRAL_SEG_KM) return 1.00;
  if (r2 > 0.99) return 0.95;   // ajuste excelente pero residuos algo mayores
  if (r2 > 0.97) return 0.90;
  if (r2 > 0.95) return 0.80;
  return 0.80;                  // r2 <= 0.95 no debería llegar aquí (cs.ts lo rechaza)
}

// ============================================================================
// DETECCIÓN DE GPS POBRE
// ============================================================================

/**
 * Tres reglas simples, según el fisiólogo. Basta que UNA se cumpla.
 *   1. Saltos de velocidad físicamente imposibles (aceleración aparente > 8 m/s²)
 *   2. Pérdida prolongada de puntos GPS (huecos temporales grandes)
 *   3. Variación de distancia incompatible con la trayectoria
 *
 * Nota: (3) requiere el stream de posición, que hoy no traemos. Se implementa
 * (1) y (2), y se deja (3) marcada para cuando tengamos latlng.
 */
export const ACEL_MAX_MS2 = 8;
export const HUECO_GPS_MAX_S = 30;

export function detectarGpsPobre(velMs: number[], timeS: number[]): boolean {
  const n = Math.min(velMs.length, timeS.length);
  if (n < 3) return true;   // sin datos suficientes -> tratar como pobre

  let huecos = 0;
  for (let i = 1; i < n; i++) {
    const dt = timeS[i] - timeS[i - 1];
    if (dt <= 0) continue;

    // (2) hueco temporal grande = pérdida de señal
    if (dt > HUECO_GPS_MAX_S) { huecos++; continue; }

    // (1) aceleración aparente imposible
    const dv = Math.abs(velMs[i] - velMs[i - 1]);
    if (dv / dt > ACEL_MAX_MS2) return true;
  }
  // más de un hueco largo: señal poco fiable
  return huecos > 1;
}

// ============================================================================
// MÉTRICAS AGREGADAS DE LOS ESFUERZOS USADOS
// ============================================================================

/** RMSE del ajuste, expresado en s/km (más interpretable que en metros). */
export function rmseEnSegPorKm(fit: CriticalSpeedFit): number | null {
  const { esfuerzos, csMs, wPrimeM } = fit;
  if (esfuerzos.length < 2) return null;

  // Residuo en distancia (m) -> traducido a ritmo (s/km) para esa duración
  let suma = 0;
  for (const e of esfuerzos) {
    const dPred = wPrimeM + csMs * e.duracionS;
    const resid = e.distanciaM - dPred;               // m
    // ¿cuánto ritmo (s/km) representa ese error de distancia?
    // pace = t/d*1000 ; dPace/dd = -t*1000/d^2
    const dPaceSegKm = Math.abs(resid) * (e.duracionS * 1000) / (e.distanciaM * e.distanciaM);
    suma += dPaceSegKm * dPaceSegKm;
  }
  return Math.sqrt(suma / esfuerzos.length);
}

/** CV medio de los esfuerzos, ponderado por duración (los largos informan más). */
export function cvMedioPonderado(esfuerzos: MejorEsfuerzo[]): number | null {
  let s = 0, d = 0;
  for (const e of esfuerzos) {
    if (e.cvRitmo !== null && isFinite(e.cvRitmo)) { s += e.cvRitmo * e.duracionS; d += e.duracionS; }
  }
  return d ? s / d : null;
}

// ============================================================================
// CÁLCULO PRINCIPAL
// ============================================================================

/**
 * Calcula la Evidence Confidence de una estimación de CS.
 *
 * `fraccionParadaMedia` y `gpsPobre` los provee el llamador, que es quien tiene
 * acceso a los streams crudos. Si no se conocen, se asumen valores conservadores.
 */
export function calcularEvidenceConfidence(
  fit: CriticalSpeedFit,
  fcMax: number | null,
  fraccionParadaMedia: number | null = null,
  gpsPobre = false,
  hoyMs?: number,   // compat con etp.ts; la recencia ya viene en fit.diasDesdeUltimo
): DesgloseConfianza {
  const R = recencia(fit.diasDesdeUltimo);

  const cv = cvMedioPonderado(fit.esfuerzos);
  const Qb = qBase(cv, fraccionParadaMedia, gpsPobre);
  const Ffc = factorFC(fit.fcMediaPonderada, fcMax);
  const Q = Qb * Ffc;

  const rmse = rmseEnSegPorKm(fit);
  const S = estabilidadAjuste(fit.r2, rmse);

  const C = R * Q * S;

  const fcFrac = (fit.fcMediaPonderada && fcMax) ? fit.fcMediaPonderada / fcMax : null;

  return {
    evidenceConfidence: Math.round(C * 100) / 100,
    recencia: R, qBase: Qb, fFc: Ffc, q: Math.round(Q * 1000) / 1000, estabilidad: S,
    diasDesdeUltimo: fit.diasDesdeUltimo,
    cvMedio: cv,
    fraccionParadaMedia,
    gpsPobre,
    fcFraccionFcmax: fcFrac,
    r2: fit.r2,
    rmseSegKm: rmse !== null ? Math.round(rmse * 100) / 100 : null,
    nActividades: fit.nActividades,
    razon: construirRazon(fit, R, Qb, Ffc, S, fcFrac),
    recomendacion: construirRecomendacion(fit, R, Ffc),
  };
}

// ============================================================================
// EXPLICACIÓN EN PROSA (honesta, sin alarmar)
// ============================================================================

function construirRazon(
  fit: CriticalSpeedFit, R: number, Qb: number, Ffc: number, S: number,
  fcFrac: number | null,
): string {
  const partes: string[] = [];

  // El ajuste matemático primero: separar "el modelo funciona" de "hay evidencia"
  if (fit.r2 >= 0.99) {
    partes.push(`El modelo de Critical Speed presenta un ajuste excelente (r² = ${fit.r2.toFixed(2)}).`);
  } else {
    partes.push(`El modelo de Critical Speed ajusta razonablemente (r² = ${fit.r2.toFixed(2)}).`);
  }

  const limitaciones: string[] = [];
  if (fit.nActividades <= 2) {
    limitaciones.push(`la mayor parte de la evidencia procede de ${fit.nActividades === 1 ? "una única actividad" : "solo dos actividades"}`);
  }
  if (R <= 0.75) {
    limitaciones.push(`el esfuerzo más reciente tiene ${fit.diasDesdeUltimo} días`);
  }
  if (Ffc <= 0.75 && fcFrac !== null) {
    limitaciones.push(`se corrió a una intensidad relativamente baja (${Math.round(fcFrac * 100)}% de la FC máxima)`);
  }
  if (Qb <= 0.75) {
    limitaciones.push("la calidad del dato es limitada (ritmo poco estable o pausas)");
  }

  if (limitaciones.length === 0) {
    partes.push("La evidencia es reciente, de alta intensidad y proviene de varias actividades independientes.");
  } else {
    partes.push(`Sin embargo, ${limitaciones.join(", ")}.`);
    partes.push("La estimación es consistente desde el punto de vista matemático, pero todavía no está suficientemente corroborada por esfuerzos de alta intensidad recientes.");
  }
  return partes.join(" ");
}

function construirRecomendacion(fit: CriticalSpeedFit, R: number, Ffc: number): string {
  // Si la evidencia ya es buena, no pedir nada.
  if (R >= 0.90 && Ffc >= 0.90 && fit.nActividades >= 3) {
    return "Tu evidencia es sólida. Mantén tu rutina de entrenamiento.";
  }
  return "Para aumentar la confianza del modelo, realiza una de las siguientes actividades en las próximas dos semanas: " +
    "un test de 30 minutos, una carrera de 5 km o 10 km, o un esfuerzo continuo de 20-30 minutos a intensidad de umbral. " +
    "Con una nueva fuente independiente de alta calidad, la confianza aumentará de forma significativa sin necesidad de modificar el modelo.";
}

// ============================================================================
// ============================================================================
// EVIDENCE SCORE POR SESIÓN  (especificación del fisiólogo, julio 2026)
// ============================================================================
// ============================================================================
/**
 * QUÉ RESUELVE
 * ----------------------------------------------------------------------------
 * Reemplaza el viejo `gradoCumplimiento`, que solo miraba cuántos minutos del
 * protocolo se completaron. El fisiólogo lo reformuló:
 *
 *   "No mediría cuánto del entrenamiento se completó. Mediría la CALIDAD de la
 *    evidencia fisiológica que produjo esa sesión."
 *
 * El Evidence Score responde UNA pregunta:
 *   ¿Cuánta información fisiológica útil produjo esta sesión para mejorar la
 *    estimación del ETP?
 *
 * Un tempo corto pero limpio vale MÁS que un tempo largo fisiológicamente
 * descontrolado. Eso es lo que hace un entrenador experimentado, y es lo que
 * distingue a TrainIQ de una planilla que solo cuenta minutos.
 *
 * ----------------------------------------------------------------------------
 * TRES COMPONENTES (pesos del fisiólogo)
 * ----------------------------------------------------------------------------
 *   1. Duración completada        35%   ¿cuánto del protocolo se hizo?
 *   2. Estabilidad fisiológica    45%   deriva cardíaca (el mejor indicador
 *                                       de si el ritmo estaba cerca del umbral)
 *   3. Adherencia al ritmo        20%   error medio respecto al ritmo objetivo
 *
 * ----------------------------------------------------------------------------
 * DOS TIPOS DE CONFLICTO — no confundirlos
 * ----------------------------------------------------------------------------
 * Ya existía en evidencia.ts un `conflicto` de MAGNITUD (el ETP sugerido difiere
 * >15 s/km del vigente). Ese sigue igual y NO se toca aquí.
 *
 * El fisiólogo introduce un conflicto distinto: EVIDENCIA DE CONFLICTO por
 * deriva alta. Cuando el atleta corrió a intensidad de umbral pero su FC derivó
 * fuerte (>7%), la sesión NO representa su capacidad real ese día:
 *
 *   "El dato importante no es que falló el entrenamiento. Es que el ritmo
 *    probablemente estaba por encima del ETP real. No usaría esa sesión para
 *    mover directamente el ETP. La clasificaría como evidencia de conflicto,
 *    que reduce la confianza del modelo y aumenta la probabilidad de prescribir
 *    un test antes de recalibrar el umbral."
 *
 * Regla operativa (decidida con el atleta): 2 conflictos en 14 días, sin una
 * evidencia limpia intermedia, disparan `requiereTest`.
 */

// ---------------------------------------------------------------------------
// TABLAS (auditables por el fisiólogo)
// ---------------------------------------------------------------------------

/** Pesos de los tres componentes del Evidence Score. Suman 1.00. */
export const PESO_DURACION = 0.35;
export const PESO_ESTABILIDAD = 0.45;
export const PESO_ADHERENCIA = 0.20;

/**
 * Peso por duración continua del esfuerzo de umbral (Caso 1 del fisiólogo).
 * NO es filtro de inclusión: el mínimo de 12 min sigue en evidencia.ts. Esto
 * modula cuánta CONFIANZA merece un tempo válido según cuánto tiempo sostuvo
 * el estado estable. Un tempo de 13 min informa, pero menos que uno de 30.
 */
export const TABLA_PESO_DURACION_TEMPO: Array<{ maxMin: number; valor: number }> = [
  { maxMin: 12,       valor: 0.00 },   // < 12 min: no válido (lo filtra evidencia.ts)
  { maxMin: 15,       valor: 0.50 },   // 12-15
  { maxMin: 20,       valor: 0.70 },   // 15-20
  { maxMin: 30,       valor: 0.90 },   // 20-30
  { maxMin: Infinity, valor: 1.00 },   // >= 30
];

/** Componente 2: estabilidad fisiológica según deriva cardíaca. */
export const TABLA_ESTABILIDAD_DERIVA: Array<{ maxDeriva: number; valor: number }> = [
  { maxDeriva: 0.03,     valor: 1.00 },   // < 3%
  { maxDeriva: 0.05,     valor: 0.90 },   // 3-5%
  { maxDeriva: 0.07,     valor: 0.75 },   // 5-7%
  { maxDeriva: Infinity, valor: 0.50 },   // > 7%
];

/** Componente 3: adherencia al ritmo según error medio (s/km) vs objetivo. */
export const TABLA_ADHERENCIA_RITMO: Array<{ maxErrSegKm: number; valor: number }> = [
  { maxErrSegKm: 2,        valor: 1.00 },   // < 2 s/km
  { maxErrSegKm: 5,        valor: 0.90 },   // 2-5
  { maxErrSegKm: 10,       valor: 0.75 },   // 5-10
  { maxErrSegKm: Infinity, valor: 0.50 },   // > 10
];

/** Umbral de deriva que marca una sesión como evidencia de conflicto. */
export const CONFLICTO_DERIVA_UMBRAL = 0.07;   // 7%
/** Nº de conflictos y ventana (días) que disparan requiereTest. */
export const CONFLICTO_N_PARA_TEST = 2;
export const CONFLICTO_VENTANA_DIAS = 14;

// ---------------------------------------------------------------------------
// TIPOS
// ---------------------------------------------------------------------------

export interface EvidenceScore {
  /** Score final 0-1: cuánta información fisiológica útil produjo la sesión. */
  score: number;

  // Los tres componentes, para que el atleta y el coach vean de dónde sale.
  cDuracion: number;
  cEstabilidad: number;
  cAdherencia: number;

  /** Peso por duración del tempo (0-1); solo aplica a evidencia tipo tempo. */
  pesoDuracionTempo: number;

  /**
   * Evidencia de conflicto: la deriva fue alta a ritmo de umbral. La sesión NO
   * debe mover el ETP directamente; es señal de que el ritmo iba por encima
   * del umbral real. Cuenta para disparar un test si se acumula.
   */
  evidenciaConflicto: boolean;

  /** Insumos crudos (trazabilidad). */
  duracionRealMin: number;
  duracionPlanMin: number;
  derivaCardiaca: number | null;
  errorRitmoSegKm: number | null;

  /** Explicación honesta para el atleta. */
  razon: string;
}

// ---------------------------------------------------------------------------
// COMPONENTES
// ---------------------------------------------------------------------------

/** Peso por duración de un tempo (tabla del fisiólogo). */
export function pesoDuracionTempo(duracionMin: number): number {
  for (const t of TABLA_PESO_DURACION_TEMPO) if (duracionMin < t.maxMin) return t.valor;
  return 1.00;
}

/** Componente 1 — duración completada (fracción del protocolo, capada a 1). */
export function compDuracion(duracionRealMin: number, duracionPlanMin: number): number {
  if (duracionPlanMin <= 0) return 0;
  return Math.min(1, duracionRealMin / duracionPlanMin);
}

/** Componente 2 — estabilidad fisiológica (deriva cardíaca). */
export function compEstabilidad(deriva: number | null): number {
  if (deriva === null) return 0.50;   // sin deriva medible: conservador
  const d = Math.max(0, deriva);      // deriva negativa (FC bajó) = muy estable
  for (const t of TABLA_ESTABILIDAD_DERIVA) if (d < t.maxDeriva) return t.valor;
  return 0.50;
}

/** Componente 3 — adherencia al ritmo (error medio vs objetivo, s/km). */
export function compAdherencia(errorSegKm: number | null): number {
  if (errorSegKm === null) return 0.75;   // sin objetivo: neutral-alto
  const e = Math.abs(errorSegKm);
  for (const t of TABLA_ADHERENCIA_RITMO) if (e < t.maxErrSegKm) return t.valor;
  return 0.50;
}

// ---------------------------------------------------------------------------
// CÁLCULO PRINCIPAL DEL EVIDENCE SCORE
// ---------------------------------------------------------------------------

/**
 * Calcula el Evidence Score de una sesión ejecutada.
 *
 * CAMBIO FASE T: la estabilidad ya NO se calcula aquí desde la deriva cruda.
 * La capa 3 (estructura.ts) decide el método correcto según el tipo de esfuerzo
 * (Cardiac Decoupling para continuo, Block Stability Index para intermitente) y
 * entrega el valor 0-1 y si hubo conflicto. Aquí solo se compone el score.
 *
 * @param duracionRealMin  minutos ejecutados (moving time)
 * @param duracionPlanMin  minutos prescritos
 * @param estabilidadValor  0-1 ya calculado por la capa 3 (el 45% del score)
 * @param estabilidadConflicto  ¿la capa 3 detectó evidencia de conflicto?
 * @param incrementoFC     % de incremento de FC medido (para la explicación), o null
 * @param errorRitmoSegKm  |ritmo real − ritmo objetivo| en s/km, o null
 * @param ritmoAUmbral     ¿el esfuerzo iba a intensidad de umbral? (para conflicto)
 */
export function calcularEvidenceScore(
  duracionRealMin: number,
  duracionPlanMin: number,
  estabilidadValor: number,
  estabilidadConflicto: boolean,
  incrementoFC: number | null,
  errorRitmoSegKm: number | null,
  ritmoAUmbral: boolean,
): EvidenceScore {
  const cDur = compDuracion(duracionRealMin, duracionPlanMin);
  const cEst = estabilidadValor;   // ya calculado por la capa 3, con el método correcto
  const cAdh = compAdherencia(errorRitmoSegKm);

  const score = PESO_DURACION * cDur + PESO_ESTABILIDAD * cEst + PESO_ADHERENCIA * cAdh;

  // Evidencia de conflicto: la capa 3 la detectó (incremento de FC >7% a intensidad
  // de trabajo). Solo cuenta como conflicto de calibración si iba a ritmo de umbral.
  const evidenciaConflicto = ritmoAUmbral && estabilidadConflicto;

  return {
    score: Math.round(score * 100) / 100,
    cDuracion: Math.round(cDur * 100) / 100,
    cEstabilidad: cEst,
    cAdherencia: cAdh,
    pesoDuracionTempo: pesoDuracionTempo(duracionRealMin),
    evidenciaConflicto,
    duracionRealMin,
    duracionPlanMin,
    derivaCardiaca: incrementoFC,
    errorRitmoSegKm,
    razon: construirRazonScore(cDur, cEst, cAdh, evidenciaConflicto, incrementoFC),
  };
}

function construirRazonScore(
  cDur: number, cEst: number, cAdh: number,
  conflicto: boolean, deriva: number | null,
): string {
  if (conflicto) {
    return `La deriva cardíaca fue alta (${deriva !== null ? (deriva * 100).toFixed(1) + "%" : "n/d"}) ` +
      "a ritmo de umbral: el ritmo probablemente estaba por encima de tu ETP real ese día. " +
      "Esta sesión no ajusta tu umbral directamente; cuenta como señal de que conviene un test.";
  }
  const partes: string[] = [];
  if (cEst >= 0.90) partes.push("tu frecuencia cardíaca se mantuvo estable");
  else if (cEst >= 0.75) partes.push("tu frecuencia cardíaca derivó algo");
  else partes.push("tu frecuencia cardíaca derivó notablemente");

  if (cDur >= 0.85) partes.push("completaste el protocolo");
  else if (cDur >= 0.5) partes.push("completaste buena parte del protocolo");
  else partes.push("hiciste una fracción del protocolo");

  if (cAdh >= 0.90) partes.push("y respetaste el ritmo objetivo");
  else if (cAdh >= 0.75) partes.push("con el ritmo cerca del objetivo");

  return partes.join(", ") + ".";
}

// ---------------------------------------------------------------------------
// ACUMULACIÓN DE CONFLICTOS -> ¿requiere test?
// ---------------------------------------------------------------------------

export interface RegistroConflicto {
  fecha: string;             // YYYY-MM-DD
  evidenciaConflicto: boolean;
  /** ¿Fue una evidencia LIMPIA de umbral? (mueve ETP, deriva baja). */
  evidenciaLimpia: boolean;
}

/**
 * Decide si el atleta necesita un test, según el patrón reciente de sesiones.
 *
 * Regla del fisiólogo + atleta: 2 conflictos dentro de 14 días, SIN una
 * evidencia limpia de umbral entre medias que "resetee" el patrón, indican que
 * el ETP vigente ya no representa al atleta y hay que recalibrar con un test.
 *
 * `registros` debe venir ordenado por fecha ASCENDENTE (viejo -> nuevo).
 */
export function requiereTest(
  registros: RegistroConflicto[],
  hoyISO: string,
): { requiere: boolean; nConflictos: number; razon: string } {
  const hoy = Date.parse(hoyISO + "T12:00:00Z");
  const ventanaMs = CONFLICTO_VENTANA_DIAS * 86400000;

  // Recorremos de más nuevo a más viejo; una evidencia limpia corta el conteo.
  let n = 0;
  for (let i = registros.length - 1; i >= 0; i--) {
    const r = registros[i];
    const t = Date.parse(r.fecha + "T12:00:00Z");
    if (hoy - t > ventanaMs) break;          // fuera de ventana
    if (r.evidenciaLimpia) break;            // el patrón se resetea
    if (r.evidenciaConflicto) n++;
  }

  const requiere = n >= CONFLICTO_N_PARA_TEST;
  return {
    requiere,
    nConflictos: n,
    razon: requiere
      ? `${n} sesiones de umbral en los últimos ${CONFLICTO_VENTANA_DIAS} días mostraron deriva alta ` +
        "sin una evidencia limpia intermedia. Tu ETP actual probablemente ya no te representa. " +
        "El motor sugiere un test (30 min o carrera de 5-10 km) para recalibrar tu umbral."
      : `${n} conflicto(s) reciente(s); aún no se requiere test.`,
  };
}