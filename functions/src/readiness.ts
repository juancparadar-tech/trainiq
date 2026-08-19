/**
 * Threshold — Readiness (Disponibilidad)
 * ============================================================================
 * QUÉ MIDE — la definición correcta
 * ----------------------------------------------------------------------------
 * Readiness NO mide "qué tan fresco estás" (eso ya lo aproxima el TSB).
 *
 * Mide: ¿QUÉ PORCENTAJE DE TU CAPACIDAD FISIOLÓGICA PUEDES EXPRESAR HOY CON UN
 *        RIESGO ACEPTABLE DE FATIGA EXCESIVA?
 *
 * Por eso la arquitectura separa dos cosas que muchas apps mezclan:
 *   - CAPACIDAD    -> el ETP (Estimated Threshold Pace). Cambia lento.
 *   - DISPONIBILIDAD -> cuánto de esa capacidad puedes usar hoy. Cambia rápido.
 *
 * Un atleta con CTL 90 y TSB 0 debe tener disponibilidad ALTA: tiene gran
 * capacidad para expresar rendimiento. Un atleta con CTL 20 y TSB 0 está
 * igualmente "equilibrado", pero no puede tolerar la misma carga. Esa
 * diferencia surge del modelo, sin reglas especiales.
 *
 * ----------------------------------------------------------------------------
 * POR QUÉ NO UNA FÓRMULA CONTINUA (historia de las decisiones)
 * ----------------------------------------------------------------------------
 * 1. Se descartó  Readiness = σ(0.18·TSB − 0.04·ATL + 0.015·CTL)
 *    PROBLEMA ESTRUCTURAL: TSB = CTL − ATL. Usar las tres variables introduce
 *    la misma información dos veces (colinealidad). Al implementarla producía
 *    absurdos: un atleta con CTL 90 / ATL 90 / TSB 0 daba Readiness 9.5
 *    ("recuperación"), y un atleta MÁS entrenado salía PEOR que uno menos
 *    entrenado con el mismo TSB.
 *
 * 2. Se descartó  Readiness = σ(a·TSB/CTL + b·ln(CTL+1) + c)
 *    PROBLEMA: TSB/CTL es inestable con CTL bajo. Un atleta con CTL 5 y TSB +2
 *    daría TSB/CTL = 0.40 y parecería "extremadamente fresco", cuando en
 *    realidad solo está poco entrenado. Además, el cociente no está validado
 *    en la literatura clásica de modelado de carga.
 *
 * 3. IMPLEMENTADO (jul 2026): Readiness = base(FatigueState), solo TSB.
 *    El modificador de CTL se retiró después: mezclaba "qué tan preparado
 *    estoy hoy" con "qué tan bueno soy corriendo", que son preguntas
 *    distintas (ver el comentario junto a `capacityModifier`, más abajo).
 *
 * 4. REFINADO (ago 2026): de escalón a interpolación continua.
 *    `base(FatigueState)` era un escalón de 5 valores fijos (35/55/75/90/85):
 *    dentro de una banda, el TSB podía moverse 20 puntos sin que el número
 *    cambiara un solo punto. Un atleta real con TSB oscilando en -10..+10
 *    (el caso normal) veía SIEMPRE 75, y el número se sentía "pegado".
 *
 *    Ahora se interpola linealmente entre los mismos 5 anclas (ver
 *    `PUNTOS_INTERPOLACION_READINESS`, más abajo) — ningún valor nuevo, solo
 *    se deja de saltar entre ellos. El único punto dado explícitamente por
 *    el fisiólogo (equilibrado=75 en TSB=0) queda intacto; el resto sigue
 *    siendo la misma derivación nuestra de antes, ahora sin discontinuidad.
 */

// ============================================================================
// 1. FATIGUE STATE — derivado solo del TSB (bandas clásicas de Banister)
// ============================================================================

export type FatigueState =
  | "fatiga_alta"
  | "fatiga_moderada"
  | "equilibrado"
  | "fresco"
  | "muy_fresco";

/** Bandas clásicas de Banister. Conocidas por los entrenadores, fáciles de auditar. */
export const BANDAS_TSB: Array<{ maxTsb: number; estado: FatigueState }> = [
  { maxTsb: -20,      estado: "fatiga_alta" },
  { maxTsb: -10,      estado: "fatiga_moderada" },
  { maxTsb: 10,       estado: "equilibrado" },
  { maxTsb: 25,       estado: "fresco" },
  { maxTsb: Infinity, estado: "muy_fresco" },
];

export function fatigueState(tsb: number): FatigueState {
  for (const b of BANDAS_TSB) if (tsb < b.maxTsb) return b.estado;
  return "muy_fresco";
}

/**
 * Readiness BASE por estado de fatiga, antes del modificador de CTL.
 *
 * El fisiólogo ancló "equilibrado ≈ 75". El resto se deriva de forma coherente
 * con sus bandas de acción (>85 calidad completa · 70-85 normal · 55-70 reducir
 * volumen · 40-55 reducir intensidad · <40 recuperación).
 *
 * PENDIENTE DE VALIDAR: solo el valor de "equilibrado" (75) viene explícito
 * del fisiólogo. Los otros cuatro son una derivación nuestra, coherente pero
 * no confirmada. Marcados aquí para que él los revise.
 */
export const BASE_POR_ESTADO: Record<FatigueState, number> = {
  fatiga_alta:     35,   // < -20  : el motor debe mandar recuperación
  fatiga_moderada: 55,   // -20..-10
  equilibrado:     75,   // -10..+10  <- ANCLA dada por el fisiólogo
  fresco:          90,   // +10..+25
  muy_fresco:      85,   // > +25  : ojo, puede ser desentrenamiento, no superpoder
};

/**
 * "muy_fresco" NO recibe la nota más alta a propósito. Un TSB > +25 suele
 * indicar pérdida de forma por descanso excesivo, no disponibilidad superior.
 * El propio interpretTSB del motor lo llama "riesgo de perder forma".
 */

// ============================================================================
// 2. TRAINING CAPACITY MODIFIER — derivado solo del CTL
// ============================================================================

/**
 * El CTL no cambia el estado de fatiga. En teoría modula cuánto puedes
 * EXPRESAR: un atleta con CTL 20 puede estar perfectamente fresco (TSB
 * positivo), pero aún no tolera sesiones tan exigentes como uno con CTL 80.
 *
 * ESTADO (auditoría, ago 2026): esta función se calcula y se expone en
 * `ReadinessResult`, pero NINGÚN módulo de prescripción la consume — ni
 * `prescripcion.ts` ni `motorV3.ts` la leen para limitar nada. El comentario
 * original decía "el CTL pasa a limitar el ESTÍMULO MÁXIMO prescribible (ver
 * maxEstimuloMult)", pero esa función nunca se escribió: el rol de "limitar
 * el volumen por lo que el atleta ha demostrado tolerar" lo cumple hoy la
 * Capacidad Demostrada (`capacidad.ts`, DCS), que es más robusta porque mira
 * evidencia real del propio atleta en vez de solo el CTL agregado.
 *
 * Se mantiene la función (es pura y barata) por si se retoma como límite
 * superior independiente del DCS, pero YA NO se expone en `ReadinessResult`
 * ni se escribe en `plan/current`: mostrar un número que no hace nada es peor
 * que no mostrarlo. Si se vuelve a cablear, hacerlo con una decisión explícita
 * de qué reemplaza o complementa, no como campo informativo suelto.
 */
export const MODIFICADORES_CTL: Array<{ maxCtl: number; mult: number }> = [
  { maxCtl: 30,       mult: 0.85 },
  { maxCtl: 60,       mult: 0.95 },
  { maxCtl: 90,       mult: 1.00 },
  { maxCtl: Infinity, mult: 1.05 },
];

export function capacityModifier(ctl: number): number {
  for (const m of MODIFICADORES_CTL) if (ctl < m.maxCtl) return m.mult;
  return 1.05;
}

// ============================================================================
// 3. READINESS Y BANDAS DE ACCIÓN
// ============================================================================

/** Bandas de acción (del fisiólogo). Definen QUÉ hace el motor con el número. */
export type AccionReadiness =
  | "calidad_completa"
  | "normal"
  | "reducir_volumen"
  | "reducir_intensidad"
  | "recuperacion";

export const BANDAS_ACCION: Array<{ minReadiness: number; accion: AccionReadiness }> = [
  { minReadiness: 85, accion: "calidad_completa" },
  { minReadiness: 70, accion: "normal" },
  { minReadiness: 55, accion: "reducir_volumen" },
  { minReadiness: 40, accion: "reducir_intensidad" },
  { minReadiness: 0,  accion: "recuperacion" },
];

export function accionPorReadiness(readiness: number): AccionReadiness {
  for (const b of BANDAS_ACCION) if (readiness >= b.minReadiness) return b.accion;
  return "recuperacion";
}

/**
 * ============================================================================
 * PRINCIPIO DE PRIORIDAD DE MODIFICACIÓN (especificación del fisiólogo)
 * ============================================================================
 *   «La disponibilidad modifica la prescripción en el siguiente orden de
 *    prioridad: (1) DENSIDAD del entrenamiento (recuperaciones), (2) VOLUMEN
 *    (repeticiones o duración total), y (3) INTENSIDAD (ritmo). La intensidad
 *    solo se modifica cuando las dos primeras medidas no son suficientes para
 *    mantener una carga fisiológicamente adecuada. Este orden preserva el
 *    objetivo adaptativo del entrenamiento y está alineado con los principios
 *    de la fisiología del ejercicio y la periodización contemporánea.»
 *
 * POR QUÉ IMPORTA: la intensidad define QUÉ SISTEMA ENERGÉTICO se entrena. Si
 * conviertes un entrenamiento de umbral en un rodaje bajando mucho el ritmo,
 * ya no estás entrenando el mismo sistema. En cambio, aumentar la recuperación
 * o quitar una repetición mantiene el objetivo fisiológico de la sesión con un
 * coste de fatiga mucho menor.
 *
 * Esto distingue a un motor que "baja ritmos" de uno que entiende qué
 * adaptación busca cada sesión.
 *
 * ----------------------------------------------------------------------------
 * LÍMITE FISIOLÓGICO A LA MODIFICACIÓN DEL RITMO
 * ----------------------------------------------------------------------------
 * NO se aplican multiplicadores porcentuales al ritmo. Se usan límites duros,
 * para que una mala semana no convierta un entreno de umbral en otra cosa:
 *
 *   Tempo / umbral : máximo ±5 s/km respecto al ETP
 *   VO₂ (Z5)       : máximo ±3%
 *   Z2             : gobernado por FC, no por ritmo (sin ajuste de ritmo)
 */
export interface EscalasPrescripcion {
  /** (2) Multiplicador del volumen: duración total y/o repeticiones. */
  volumen: number;
  /** (1) Multiplicador de la recuperación entre repeticiones. >1 = más descanso. */
  densidad: number;
  /**
   * (3) Ajuste de intensidad. ÚLTIMO RECURSO.
   * `segPorKm` = cuánto se ralentiza el ritmo de umbral (s/km). 0 = no tocar.
   * Límite duro: nunca más de 5 s/km en tempo (ver LIMITE_TEMPO_SEG_KM).
   */
  intensidadSegPorKm: number;
  /** ¿Se permite trabajo de alta intensidad (Z4-Z5)? */
  permiteAltaIntensidad: boolean;
  /** ¿La sesión se degrada a rodaje suave sin calidad? */
  soloRodajeSuave: boolean;
  /** Zona techo cuando no se permite alta intensidad. */
  zonaTecho: "Z5" | "Z3" | "Z2";
}

/**
 * Tabla del fisiólogo, literal:
 *
 *   Readiness  Acción               Volumen   Intensidad   Recuperación
 *   85-100     Calidad completa     100%      100%         100%
 *   70-84      Calidad normal       90-95%    100%         +10%
 *   55-69      Conservador          70-80%    97-98%       +25%
 *   40-54      Recuperación activa  40-60%    Z2-Z3        +50%
 *   <40        Solo recuperación    30-40%    Z1-Z2        libre
 *
 * Nótese el ORDEN: la recuperación (densidad) se toca primero y siempre.
 * El ritmo solo se toca a partir de "Conservador", y muy poco (2-3 s/km).
 */
export const ESCALAS_POR_ACCION: Record<AccionReadiness, EscalasPrescripcion> = {
  // 85-100: nada se modifica
  calidad_completa: {
    volumen: 1.00, densidad: 1.00, intensidadSegPorKm: 0,
    permiteAltaIntensidad: true, soloRodajeSuave: false, zonaTecho: "Z5",
  },
  // 70-84: solo densidad (+10%). El ritmo NO se toca.
  normal: {
    volumen: 0.925, densidad: 1.10, intensidadSegPorKm: 0,
    permiteAltaIntensidad: true, soloRodajeSuave: false, zonaTecho: "Z5",
  },
  // 55-69: densidad (+25%), volumen (75%), y apenas 3 s/km de ritmo
  reducir_volumen: {
    volumen: 0.75, densidad: 1.25, intensidadSegPorKm: 3,
    permiteAltaIntensidad: true, soloRodajeSuave: false, zonaTecho: "Z5",
  },
  // 40-54: recuperación activa. Se mantiene el estímulo, no se desarrolla el umbral.
  reducir_intensidad: {
    volumen: 0.50, densidad: 1.50, intensidadSegPorKm: 5,   // límite duro: 5 s/km
    permiteAltaIntensidad: false, soloRodajeSuave: false, zonaTecho: "Z3",
  },
  // <40: solo recuperación. Sin calidad.
  recuperacion: {
    volumen: 0.35, densidad: 1.00, intensidadSegPorKm: 0,   // sin ritmo: gobierna la FC
    permiteAltaIntensidad: false, soloRodajeSuave: true, zonaTecho: "Z2",
  },
};

// ---- Límites fisiológicos duros para la modificación del ritmo ----
/** Tempo/umbral: nunca más de 5 s/km respecto al ETP. */
export const LIMITE_TEMPO_SEG_KM = 5;
/** VO₂ (Z5): nunca más de un 3% de variación. */
export const LIMITE_VO2_FRACCION = 0.03;

/**
 * Aplica el ajuste de intensidad al ritmo de umbral, respetando el límite duro.
 * Devuelve el ritmo prescrito (s/km). Nunca degrada un tempo a un rodaje.
 */
export function ritmoAjustado(etpSegPorKm: number, escalas: EscalasPrescripcion): number {
  const delta = Math.min(escalas.intensidadSegPorKm, LIMITE_TEMPO_SEG_KM);
  return etpSegPorKm + delta;   // más segundos = más lento
}

/** Ajuste de intensidad para VO₂, con su propio límite (±3%). */
export function ritmoVO2Ajustado(paceVO2SegPorKm: number, escalas: EscalasPrescripcion): number {
  if (!escalas.permiteAltaIntensidad) return paceVO2SegPorKm; // no aplica: no habrá VO₂
  const deltaMax = paceVO2SegPorKm * LIMITE_VO2_FRACCION;
  const delta = Math.min(escalas.intensidadSegPorKm, deltaMax);
  return paceVO2SegPorKm + delta;
}

// ============================================================================
// RESULTADO
// ============================================================================

export interface ReadinessResult {
  /** 0-100. Porcentaje de tu capacidad que puedes expresar hoy. */
  readiness: number;

  // Las dos variables explícitas, visibles por separado
  fatigueState: FatigueState;
  baseFatiga: number;

  // Insumos
  tsb: number;
  ctl: number;

  // Qué hace el motor con esto
  accion: AccionReadiness;
  escalas: EscalasPrescripcion;

  /** Explicación honesta para el atleta. */
  estado: string;
  recomendacion: string;
  /** Advertencia de bienestar, si aplica. */
  advertencia: string | null;
}

const ETIQUETA_ESTADO: Record<FatigueState, string> = {
  fatiga_alta:     "Fatiga alta",
  fatiga_moderada: "Fatiga moderada",
  equilibrado:     "Equilibrado",
  fresco:          "Fresco",
  muy_fresco:      "Muy fresco",
};

const RECOMENDACION: Record<AccionReadiness, string> = {
  calidad_completa:
    "Estás listo para una sesión de calidad completa. Ejecuta el plan tal como está.",
  normal:
    "Disponible para entrenar. Mantén la sesión prevista y el ritmo objetivo; solo se alargaron un poco las recuperaciones.",
  reducir_volumen:
    "Disponible, con margen limitado. El motor alargó las recuperaciones y recortó el volumen. El ritmo apenas cambia: el objetivo de la sesión se mantiene.",
  reducir_intensidad:
    "Hoy no buscamos desarrollar el umbral, sino mantener el estímulo. Menos repeticiones, más recuperación, y el ritmo cede un poco (nunca más de 5 s/km).",
  recuperacion:
    "Hoy toca recuperar. La sesión se convirtió en un rodaje suave gobernado por tu frecuencia cardíaca. Forzar aquí no construye forma, la destruye.",
};

/**
 * Puntos de control para la interpolación continua del readiness (coach, ago
 * 2026). Son EXACTAMENTE los mismos anclas que ya tenía el escalón por
 * bandas — ningún valor nuevo, solo se deja de saltar entre ellos.
 *
 * Antes, TSB=-9 y TSB=+9 daban el MISMO readiness (75, el escalón plano de
 * "equilibrado"), aunque fisiológicamente uno está casi entrando en fatiga
 * moderada y el otro casi saliendo hacia fresco. Un atleta real con TSB
 * oscilando en -10..+10 (el caso normal semana a semana) veía el mismo
 * número casi todos los días — que es exactamente el síntoma que reportó el
 * coach: "siempre me aparece en 75 y a veces en 35, pero no valores
 * distintos".
 *
 * Fuera de [-20, +25] se mantiene el valor de borde (sin extrapolar): no
 * hay ancla del fisiólogo más allá de ese rango, y extrapolar sin límite
 * podría producir números absurdos con un TSB muy extremo.
 */
const PUNTOS_INTERPOLACION_READINESS: Array<[tsb: number, readiness: number]> = [
  [-20, 35],
  [-10, 55],
  [0, 75],   // <- ANCLA dada por el fisiólogo, intacta
  [10, 90],
  [25, 85],
];

function readinessInterpolado(tsb: number): number {
  const pts = PUNTOS_INTERPOLACION_READINESS;
  if (tsb <= pts[0][0]) return pts[0][1];
  if (tsb >= pts[pts.length - 1][0]) return pts[pts.length - 1][1];
  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[i + 1];
    if (tsb >= x0 && tsb <= x1) {
      const t = (tsb - x0) / (x1 - x0);
      return y0 + t * (y1 - y0);
    }
  }
  return pts[pts.length - 1][1];   // inalcanzable, por completitud
}

export function calcularReadiness(tsb: number, ctl: number): ReadinessResult {
  const estado = fatigueState(tsb);
  const base = BASE_POR_ESTADO[estado];
  // El multiplicador de CTL YA NO entra en el readiness (coach, jul 2026):
  // "Readiness responde ¿qué tan preparado estoy HOY para asimilar
  //  entrenamiento?, no ¿qué tan bueno soy corriendo?". Un principiante
  //  recuperado debe tener readiness alto aunque solo pueda correr 30 min.
  // El límite de estímulo por capacidad lo cumple hoy la Capacidad Demostrada
  // (capacidad.ts, DCS), no capacityModifier() — ver el comentario junto a su
  // definición más arriba.

  // Readiness = interpolación continua sobre el TSB, acotada a [0, 100].
  // `base` (el escalón por bandas) se conserva solo en `baseFatiga`, como
  // referencia de auditoría de qué banda ancla el número.
  const readiness = Math.max(0, Math.min(100, Math.round(readinessInterpolado(tsb))));

  const accion = accionPorReadiness(readiness);
  const escalas = ESCALAS_POR_ACCION[accion];

  // Advertencias de bienestar. Nunca empujamos a entrenar con fatiga excesiva.
  let advertencia: string | null = null;
  if (estado === "fatiga_alta") {
    advertencia = "Tu fatiga acumulada está alta (riesgo de sobreentrenamiento). " +
      "Considera descansar más días o consultar a tu entrenador. " +
      "Threshold no reemplaza a un médico ni a un entrenador humano.";
  } else if (estado === "muy_fresco") {
    advertencia = "Llevas tiempo con poca carga. Esto suele indicar pérdida de forma " +
      "por descanso prolongado, no disponibilidad superior. Retoma progresivamente.";
  }

  return {
    readiness,
    fatigueState: estado,
    baseFatiga: base,
    tsb, ctl,
    accion,
    escalas,
    estado: ETIQUETA_ESTADO[estado],
    recomendacion: RECOMENDACION[accion],
    advertencia,
  };
}