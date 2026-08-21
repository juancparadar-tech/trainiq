/**
 * Threshold — Evidence Confidence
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
 *
 * ----------------------------------------------------------------------------
 * REGLA DE RECENCIA (especificación literal del fisiólogo)
 * ----------------------------------------------------------------------------
 *   «La recencia (R) refleja la antigüedad de la EVIDENCIA DOMINANTE que
 *    sustenta la estimación de Critical Speed, no la fecha del esfuerzo más
 *    reciente. Cuando la estimación se basa en múltiples esfuerzos de distinta
 *    antigüedad, R se calcula a partir de una EDAD EFECTIVA ponderada por la
 *    contribución de cada esfuerzo al ajuste. De esta forma, esfuerzos
 *    recientes pero poco informativos no incrementan artificialmente la
 *    confianza del modelo.»
 *
 *   edadEfectiva = Σ(wᵢ · edadᵢ) / Σwᵢ
 *
 *   donde wᵢ = INFORMACIÓN FISIOLÓGICA DEL ESFUERZO.
 *
 *   En esta versión, esa información se aproxima como:
 *
 *        información fisiológica = duración × calidad
 *
 *   (Qᵢ = calidad objetiva del esfuerzo: CV del ritmo, pausas, GPS)
 *
 *   El nombre importa: no es "duración × calidad" por capricho aritmético, sino
 *   porque un esfuerzo largo y limpio CONTIENE MÁS INFORMACIÓN sobre la
 *   capacidad sostenible. Un bloque de 30 min aporta varias veces más evidencia
 *   sobre la Critical Speed que uno de 3 min. Si en el futuro encontramos una
 *   mejor forma de medir esa información, cambia la aproximación, no el concepto.
 *
 *   Por qué NO el más reciente: un esfuerzo de 3 min de hace 2 días no debe
 *   hacer parecer "nuevo" un modelo cuya evidencia principal es un 30 min de
 *   hace 90 días. Los esfuerzos largos definen la pendiente de la relación
 *   distancia-tiempo, y por tanto la CS.
 *
 *   Por qué NO el más antiguo: penalizaría en exceso cuando sí existen
 *   esfuerzos recientes relevantes.
 *
 *   Por qué NO la mediana: ignora la importancia relativa de cada observación.
 *
 *   DESCARTADO EXPLÍCITAMENTE: usar √duración para atenuar el peso de los
 *   esfuerzos largos. Reduciría artificialmente la diferencia entre esfuerzos
 *   muy informativos y poco informativos, subiendo la confianza sin base
 *   fisiológica. Si el modelo resulta demasiado conservador, se ajustará la
 *   función de recencia o se calibrarán los factores de calidad con datos
 *   reales — nunca el peso de la duración sin evidencia que lo justifique.
 *
 *   (v2 futura: decaimiento exponencial wᵢ = Qᵢ·e^(−tᵢ/τ) con τ≈45 días,
 *    aplicado ANTES del ajuste. Más elegante, pero menos auditable. No en v1.)
 */

import { MejorEsfuerzo, CriticalSpeedFit } from "./cs";
import { qbaseCV } from "./evidenceScore";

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
  cobertura: number;     // ver coberturaDuraciones() -- amplitud con anclas, no duración máxima

  // Insumos que produjeron esos factores (trazabilidad)
  edadEfectivaDias: number;   // antigüedad ponderada de la evidencia dominante
  diasDesdeUltimo: number;    // solo informativo: el esfuerzo más reciente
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

/** R — Recencia, a partir de la EDAD EFECTIVA de la evidencia (no de la más reciente). */
export function recencia(edadEfectivaDias: number): number {
  for (const t of TABLA_RECENCIA) if (edadEfectivaDias <= t.maxDias) return t.valor;
  return 0.40;
}

/**
 * Calidad objetiva de UN esfuerzo individual (para ponderarlo).
 * Misma lógica escalonada que qBase, aplicada a un solo esfuerzo.
 */
export function calidadEsfuerzo(e: MejorEsfuerzo): number {
  const cv = e.cvRitmo ?? 1.0;
  if (cv < 0.04) return 1.00;
  if (cv < 0.06) return 0.90;
  if (cv < 0.10) return 0.75;
  return 0.50;
}

/**
 * INFORMACIÓN FISIOLÓGICA de un esfuerzo: cuánto nos dice sobre la capacidad
 * sostenible del atleta. Aproximada en v1 como duración × calidad.
 */
export function informacionFisiologica(e: MejorEsfuerzo): number {
  return e.duracionS * calidadEsfuerzo(e);
}

/**
 * EDAD EFECTIVA de la evidencia (días).
 *
 *   edadEfectiva = Σ(wᵢ · edadᵢ) / Σwᵢ    con  wᵢ = información fisiológica
 *
 * Un 30 min limpio pesa mucho más que un 3 min con ritmo errático.
 * Así, la evidencia DOMINANTE determina la antigüedad del modelo, y un
 * esfuerzo reciente pero poco informativo no lo rejuvenece artificialmente.
 */
export function edadEfectivaEvidencia(
  esfuerzos: MejorEsfuerzo[],
  hoyMs: number = Date.now(),
): number | null {
  if (!esfuerzos.length) return null;
  const edadDias = (day: string) => (hoyMs - new Date(day + "T12:00:00").getTime()) / 86400000;

  let sumaPesoEdad = 0, sumaPeso = 0;
  for (const e of esfuerzos) {
    const w = informacionFisiologica(e);   // duración × calidad (v1)
    if (w <= 0) continue;
    sumaPesoEdad += w * Math.max(edadDias(e.day), 0);
    sumaPeso += w;
  }
  if (sumaPeso === 0) return null;
  return sumaPesoEdad / sumaPeso;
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
  // UMBRAL DURO, y a propósito: el GPS corrupto es un fallo de calidad, no una
  // variación fisiológica. "Los umbrales duros se reservan solo para condiciones
  // de seguridad o calidad claramente inválida."
  if (gpsPobre) return 0.50;

  // El CV ahora es CURVA, no escalón. Antes: CV<4% -> 1.00, 4-6% -> 0.90...
  // Ese corte contradecía al Execution Score, que ya era continuo: dos módulos
  // midiendo lo mismo de forma distinta.
  //
  // La curva de Qbase es MÁS TOLERANTE que la de Execution: una observación
  // imperfecta sigue aportando información al modelo, aunque el atleta no la
  // haya ejecutado perfecta.
  const porCV = qbaseCV(cvMedio) ?? 0.50;

  // Las pausas también degradan, de forma continua.
  const par = fraccionParada ?? 0.10;
  let porPausas = 1.00;
  if (par >= 0.10) porPausas = 0.60;
  else if (par > 0.02) porPausas = 1.00 - (par - 0.02) * 5;   // 2%->1.00, 10%->0.60

  // Manda el peor de los dos: un dato con GPS limpio pero lleno de pausas no es
  // fiable, por muy constante que fuera el ritmo.
  return Math.round(Math.min(porCV, porPausas) * 100) / 100;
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
/**
 * COBERTURA DE DURACIONES (firmada por el fisiólogo, ago 2026).
 * El modelo Critical Speed estima el umbral (esfuerzo de ~30-60 min) trazando
 * una recta hiperbólica velocidad-tiempo: d = W' + CS·t. Lo que determina si
 * esa recta significa algo NO es la duración del esfuerzo más largo -- es el
 * BRAZO DE PALANCA: la separación entre un esfuerzo corto (dominio de D',
 * ~2-4 min) y uno largo (cerca de la asíntota CS, idealmente >=15 min). Un
 * atleta con esfuerzos en 18, 19 y 20 minutos tiene duración máxima excelente
 * y una estimación de CS pésima -- no hay nada que fije D' por el lado corto,
 * y la versión anterior de esta función (basada en el máximo) le habría dado
 * cobertura 1.00: un falso positivo de confianza justo donde el modelo es más
 * frágil.
 *
 * El ancla corta exige <=4 min (240s), no <=5: a 5-6 min todavía hay
 * contribución sustancial de CS, es la misma zona ambigua que originó esta
 * revisión (un tramo de 5-6 min moviendo la CS sin corroboración). Dejar que
 * 5 min cuente como "corta" habría permitido que un atleta con soporte
 * apiñado en el medio (5, 6, 12 min: nada genuino en ningún extremo) pasara
 * como bien anclado.
 *
 * El ancla larga tiene dos escalones: >=15 min es la zona donde D' ya casi no
 * aporta (ideal); >=12 min todavía sirve pero con D' apreciable (aceptable,
 * penalizada). Nótese que en la práctica el catálogo de duraciones muestreadas
 * (DURACIONES_CS: 3/5/8/12/20/30 min) no tiene un punto exactamente en 15, así
 * que el escalón "ideal" en la práctica lo satisface el de 20 min.
 *
 *   ancla corta (<=4min) + ancla larga ideal (>=15min)      -> 1.00 (brazo completo)
 *   ancla corta (<=4min) + ancla larga aceptable (>=12min)  -> 0.55 (larga débil: semi-extrapolación)
 *   solo uno de los dos extremos, sin el otro                -> 0.30 (sin brazo de palanca)
 *   ninguno de los dos                                        -> 0.20
 *
 * Nota de alcance: esto mide si la evidencia está bien ANCLADA en duración.
 * No mide si esa evidencia está LIMPIA (deriva cardíaca, calor, pausas) --
 * eso ya lo captura Q (qBase × fFc) por otra vía. Ver el factor de
 * amortiguación en etp.ts, que combina cobertura Y limpieza (Cob × Q) antes
 * de aplicar un salto de ETP -- cobertura perfecta no es permiso para aplicar
 * un esfuerzo sucio completo.
 */
export function coberturaDuraciones(esfuerzos: MejorEsfuerzo[]): number {
  if (!esfuerzos.length) return 0.5;
  const durs = esfuerzos.map((e) => e.duracionS);
  const anclaCorta = durs.some((d) => d <= 240);          // <=4min: dominio de D'
  const anclaLargaIdeal = durs.some((d) => d >= 900);      // >=15min: cerca de la asíntota
  const anclaLargaAceptable = durs.some((d) => d >= 720);  // >=12min: borde, D' aún presente

  if (anclaCorta && anclaLargaIdeal) return 1.00;
  if (anclaCorta && anclaLargaAceptable) return 0.55;
  if (anclaCorta || anclaLargaIdeal || anclaLargaAceptable) return 0.30;
  return 0.20;
}

export function calcularEvidenceConfidence(
  fit: CriticalSpeedFit,
  fcMax: number | null,
  fraccionParadaMedia: number | null = null,
  gpsPobre = false,
  hoyMs: number = Date.now(),
): DesgloseConfianza {
  // R se calcula sobre la EDAD EFECTIVA de la evidencia, no sobre el esfuerzo
  // más reciente. Un 3 min de hace 2 días no rejuvenece un modelo sostenido
  // por un 30 min de hace 90.
  const edadEfectiva = edadEfectivaEvidencia(fit.esfuerzos, hoyMs) ?? fit.diasDesdeUltimo;
  const R = recencia(edadEfectiva);

  const cv = cvMedioPonderado(fit.esfuerzos);
  const Qb = qBase(cv, fraccionParadaMedia, gpsPobre);
  const Ffc = factorFC(fit.fcMediaPonderada, fcMax);
  const Q = Qb * Ffc;

  const rmse = rmseEnSegPorKm(fit);
  const S = estabilidadAjuste(fit.r2, rmse);

  const Cob = coberturaDuraciones(fit.esfuerzos);
  const C = R * Q * S * Cob;

  const fcFrac = (fit.fcMediaPonderada && fcMax) ? fit.fcMediaPonderada / fcMax : null;

  return {
    evidenceConfidence: Math.round(C * 100) / 100,
    recencia: R, qBase: Qb, fFc: Ffc, q: Math.round(Q * 1000) / 1000, estabilidad: S,
    cobertura: Cob,
    edadEfectivaDias: Math.round(edadEfectiva),
    diasDesdeUltimo: fit.diasDesdeUltimo,
    cvMedio: cv,
    fraccionParadaMedia,
    gpsPobre,
    fcFraccionFcmax: fcFrac,
    r2: fit.r2,
    rmseSegKm: rmse !== null ? Math.round(rmse * 100) / 100 : null,
    nActividades: fit.nActividades,
    razon: construirRazon(fit, R, Qb, Ffc, S, fcFrac, Math.round(edadEfectiva)),
    recomendacion: construirRecomendacion(fit, R, Ffc),
  };
}

// ============================================================================
// EXPLICACIÓN EN PROSA (honesta, sin alarmar)
// ============================================================================

function construirRazon(
  fit: CriticalSpeedFit, R: number, Qb: number, Ffc: number, S: number,
  fcFrac: number | null, edadEfectiva: number,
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
    limitaciones.push(`la evidencia que la sostiene tiene unos ${edadEfectiva} días de antigüedad`);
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