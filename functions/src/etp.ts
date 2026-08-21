/**
 * Threshold — ETP (Estimated Threshold Pace)
 * ============================================================================
 * ORQUESTADOR de la capacidad fisiológica del atleta.
 *
 * Une las piezas del rediseño:
 *   cs.ts        -> Critical Speed (fuente primaria de evidencia)
 *   confianza.ts -> Evidence Confidence (C = R × Q × S)
 *
 * PRINCIPIO CENTRAL (validado con el fisiólogo):
 *   El ETP es la CAPACIDAD del atleta. Cambia lento y NO baja porque el atleta
 *   esté desentrenado. Lo que baja con el desentrenamiento es la DISPONIBILIDAD
 *   (readiness.ts), es decir, cuánto de esa capacidad puede expresar hoy.
 *
 *   Mal (motor viejo):  "tu umbral bajó a 6:00 porque vienes flojo"
 *   Bien (motor nuevo): "tu umbral es 5:53 (confianza 31%), y hoy puedes
 *                        expresar el 64% de tu capacidad"
 *
 * DOS ESTADOS DISTINTOS, nunca confundirlos:
 *   a) SIN EVIDENCIA     -> etp = null, evidenceConfidence = 0. No se inventa.
 *   b) EVIDENCIA PARCIAL -> etp = valor, confianza baja, y una recomendación
 *                           concreta para mejorarla.
 *
 * FUENTES: hoy solo Critical Speed. Cuando existan el clasificador de evidencia
 * (carreras, tempos) y la deriva cardíaca, se fusionarán con pesos normalizados:
 *   wᵢ = (wᵢᵐᵃˣ · Cᵢ) / Σⱼ(wⱼᵐᵃˣ · Cⱼ)
 * Ese es el siguiente paso del rediseño; la estructura ya está preparada.
 *
 * ----------------------------------------------------------------------------
 * SELECCIÓN DE VENTANA (regla del fisiólogo)
 * ----------------------------------------------------------------------------
 * DESCARTADO: "la primera ventana válida gana" (era 90, luego 120). Demasiado
 * frágil: con nuestro atleta, la ventana de 90 días daba CS 6:10 y la de 120
 * daba 5:52. La corta ganaba solo por ser primera, descartando el mejor
 * esfuerzo del atleta. Eso es sesgo de recencia, no fisiología.
 *
 * DESCARTADO TAMBIÉN:
 *   - "siempre 120": usa evidencia que quizá ya no representa al atleta.
 *   - "la CS más alta": sesgo optimista. Un día extraordinario no debe gobernar
 *     el modelo. Los entrenadores buscan CONSISTENCIA, no picos.
 *
 * IMPLEMENTADO — se elige por CALIDAD DE LA EVIDENCIA:
 *   1. Ajustar CS con 90 días y con 120 días.
 *   2. Calcular la Evidence Confidence de cada ajuste.
 *   3. Si |ΔConfianza| >= 10 puntos -> gana el de mayor confianza.
 *   4. Si |ΔConfianza| < 10 puntos -> FUSIONAR ambas, con media ponderada por
 *      confianza (no media simple).
 *   5. PRECONDICIÓN DE INDEPENDENCIA (regla del fisiólogo): solo se fusiona si
 *      AMBAS hipótesis se apoyan en evidencia razonablemente independiente.
 *
 * ----------------------------------------------------------------------------
 * INDEPENDENCIA DE LA EVIDENCIA
 * ----------------------------------------------------------------------------
 *   «Solo fusionar si las dos estimaciones provienen de conjuntos de evidencia
 *    razonablemente independientes. Si una de las ventanas está dominada por una
 *    única actividad, no la consideraría una hipótesis independiente.»
 *
 * POR QUÉ: los mejores esfuerzos de 5, 8, 12, 20 y 30 min de una misma carrera
 * NO son cinco observaciones independientes: son UNA fuente fisiológica
 * observada a distintas escalas temporales. La información efectiva es mucho
 * menor de lo que aparenta.
 *
 * Caso real que motivó la regla: la ventana de 120 días daba CS 5:52 (mejor que
 * los 6:10 de la de 90), pero sus cinco esfuerzos largos salían todos de la
 * misma carrera del 14 de abril. Fusionar habría dejado que una sola carrera
 * antigua arrastrara el modelo durante meses.
 *
 * FUTURO (v2): eliminar las ventanas por completo. Son artificiales: la
 * fisiología no cambia porque pasen 89, 90 o 91 días. En su lugar, dar a cada
 * esfuerzo un peso wᵢ = Qᵢ·e^(−tᵢ/τ) con τ≈45-60 días, aplicado antes del
 * ajuste. Un esfuerzo de ayer pesa mucho; uno de hace 120 días pesa poco, pero
 * no desaparece. Elimina la discontinuidad artificial.
 */

import { HrVelStream } from "./strava/client";
import {
  mejoresEsfuerzosDeActividad, consolidarMejores, ajustarCriticalSpeed,
  MejorEsfuerzo, VENTANAS_CS_DIAS,
} from "./cs";
import {
  calcularEvidenceConfidence, detectarGpsPobre, DesgloseConfianza,
} from "./confianza";
import { evaluarIncertidumbre, Incertidumbre } from "./incertidumbre";

// ============================================================================
// TIPOS
// ============================================================================

/** Una fuente de evidencia sobre el ETP. Hoy solo hay una: Critical Speed. */
export interface FuenteEvidencia {
  nombre: "critical_speed" | "carrera" | "tempo" | "deriva_cardiaca";
  /** Peso máximo de esta fuente (del fisiólogo: CS 35-40%, carrera 25-30%, ...). */
  pesoMaximo: number;
  /** Estimación de ETP de esta fuente (s/km), o null si no hay datos. */
  etpSegPorKm: number | null;
  /** Evidence Confidence de esta fuente (0-1). */
  confianza: number;
  /** Peso efectivo tras normalizar. Se llena en la fusión. */
  pesoEfectivo?: number;
}

/** El objeto completo de capacidad fisiológica. */
export interface ThresholdEstimate {
  /** Estimated Threshold Pace (s/km). null = no hay evidencia suficiente. */
  etpSegPorKm: number | null;
  /** Evidence Confidence global (0-1). 0 = sin evidencia. */
  evidenceConfidence: number;

  /** De dónde sale. Hoy: solo critical_speed. */
  fuentes: FuenteEvidencia[];

  /** Desglose del cálculo de confianza, para auditar y explicar. */
  desglose: DesgloseConfianza | null;

  /** Parámetros del modelo de Critical Speed (si se pudo ajustar). */
  criticalSpeed: {
    csPaceSegKm: number;
    wPrimeM: number;
    r2: number;
    nPuntos: number;
    nActividades: number;
    ventanaDias: number;
    /**
     * Bandas de duración (s) que sostienen hoy la recta -- subconjunto de
     * DURACIONES_CS (3/5/8/12/20/30 min). Se calculaba y se descartaba antes
     * de guardar: sin esto no hay forma de auditar si el ajuste se apoya en
     * un rango amplio de duraciones o en unos pocos puntos pegados en la
     * misma banda (pregunta del fisiólogo sobre la volatilidad de la CS).
     */
    duracionesUsadas: number[];
    /** Resumen ligero de los esfuerzos que entraron al ajuste (sin el stream crudo). */
    esfuerzos: Array<{ duracionS: number; paceSegKm: number; day: string; activityId: string }>;
  } | null;

  /**
   * Trazabilidad COMPLETA de la amortiguación (fisiólogo, ago 2026): "un
   * mecanismo de amortiguación que no puede probar cuál era el valor que
   * amortiguó no está verificado, está plausible". Se persiste el insumo
   * (`etpAnteriorSegPorKm`, tal cual se leyó al entrar a este cálculo) junto
   * con el resultado, para poder auditar después -- ante cualquier duda sobre
   * si el "anterior" de una corrida era un valor estable o el output de un
   * recálculo automático inmediatamente anterior -- exactamente qué punto de
   * partida se usó, no solo que el mecanismo corrió.
   */
  amortiguacion: {
    etpAnteriorSegPorKm: number | null;   // insumo: lo que había ANTES de esta corrida
    etpCrudoSegPorKm: number;             // el ajuste de CS sin amortiguar (mejor.fit.csPaceSegKm)
    cobertura: number;
    q: number;
    factor: number;                       // cobertura × q
    etpAplicadoSegPorKm: number;          // resultado: lo que de verdad se guardó como ETP
    seAmortiguo: boolean;
    calculadoEn: number;                  // Date.now() de ESTA corrida -- para correlacionar con cron
  } | null;

  /**
   * Las tres capas de incertidumbre: rango probable, banderas de sesgo, riesgo.
   * NO sale del r² (eso mide precisión matemática, no validez fisiológica),
   * sino de la Evidence Confidence.
   */
  incertidumbre: Incertidumbre | null;

  /** Explicación honesta, en prosa, para el atleta. */
  razon: string;
  /** Qué hacer para mejorar la estimación. */
  recomendacion: string;

  /** Cuándo se calculó. */
  updated: string;   // YYYY-MM-DD
}

/** Una actividad candidata, con sus streams ya traídos. */
export interface ActividadConStream {
  id: string;
  day: string;          // YYYY-MM-DD
  stream: HrVelStream;
}

// ============================================================================
// PESOS MÁXIMOS POR FUENTE (del fisiólogo)
// ============================================================================
/**
 * Diferencia de confianza (en puntos porcentuales) a partir de la cual se elige
 * una ventana en vez de fusionar. Por debajo, las dos hipótesis son comparables
 * y se fusionan ponderando por confianza.
 */
export const DELTA_CONFIANZA_DECIDE = 10;

/**
 * Mínimo de actividades independientes para que una ventana cuente como
 * hipótesis propia y pueda entrar en una fusión. Con menos, la estimación está
 * dominada por una sola sesión: los esfuerzos de distintas duraciones que salen
 * de ella no son observaciones independientes.
 */
export const MIN_ACTIVIDADES_INDEPENDIENTES = 3;

/** ¿Esta ventana se apoya en evidencia suficientemente independiente? */
export function evidenciaIndependiente(nActividades: number): boolean {
  return nActividades >= MIN_ACTIVIDADES_INDEPENDIENTES;
}

export const PESO_MAX = {
  critical_speed: 0.40,
  carrera:        0.30,
  tempo:          0.20,
  deriva_cardiaca:0.10,
} as const;

// ============================================================================
// CÁLCULO
// ============================================================================

/**
 * Calcula el ETP a partir de las actividades del atleta.
 *
 * Prueba las ventanas de CS en orden (90, luego 120 días) y se queda con la
 * primera que produzca un ajuste válido. Una ventana más corta es preferible:
 * la evidencia es más reciente.
 */
export function calcularETP(
  actividades: ActividadConStream[],
  fcMax: number | null,
  hoyMs: number = Date.now(),
  etpAnteriorSegPorKm: number | null = null,
): ThresholdEstimate {
  const hoyStr = new Date(hoyMs).toISOString().slice(0, 10);

  // --- Extraer mejores esfuerzos de todas las actividades ---
  let todos: MejorEsfuerzo[] = [];
  let gpsPobreGlobal = false;
  let sumaParadas = 0, nStreams = 0;

  for (const a of actividades) {
    if (detectarGpsPobre(a.stream.velMs, a.stream.timeS)) { gpsPobreGlobal = true; }
    // fracción de puntos casi parados, como proxy de pausas
    let parados = 0;
    for (const v of a.stream.velMs) if (v <= 0.5) parados++;
    sumaParadas += a.stream.n ? parados / a.stream.n : 1;
    nStreams++;

    todos = todos.concat(mejoresEsfuerzosDeActividad(a.stream, a.id, a.day));
  }
  const fraccionParadaMedia = nStreams ? sumaParadas / nStreams : null;

  const dias = (d: string) => (hoyMs - new Date(d + "T12:00:00").getTime()) / 86400000;

  // --- Evaluar TODAS las ventanas como hipótesis competidoras ---
  // No gana la primera válida ni la más corta: gana la de mejor evidencia.
  interface Candidata {
    fit: NonNullable<ReturnType<typeof ajustarCriticalSpeed> extends { ok: true; fit: infer F } ? F : never>;
    conf: DesgloseConfianza;
  }
  const candidatas: Array<{ fit: any; conf: DesgloseConfianza }> = [];

  for (const ventana of VENTANAS_CS_DIAS) {
    const enVentana = todos.filter((e) => dias(e.day) <= ventana);
    const mejores = consolidarMejores(enVentana);
    const res = ajustarCriticalSpeed(mejores, ventana, fcMax, hoyMs);
    if (!res.ok) continue;
    const conf = calcularEvidenceConfidence(res.fit, fcMax, fraccionParadaMedia, gpsPobreGlobal, hoyMs);
    candidatas.push({ fit: res.fit, conf });
  }

  if (candidatas.length > 0) {
    // Ordenar por Evidence Confidence (mayor primero).
    candidatas.sort((a, b) => b.conf.evidenceConfidence - a.conf.evidenceConfidence);
    const mejor = candidatas[0];

    // ¿Hay una segunda hipótesis comparable? -> fusionar.
    let etpFinal = mejor.fit.csPaceSegKm;
    let confFinal = mejor.conf.evidenceConfidence;
    let notaVentana = "";

    if (candidatas.length > 1) {
      const segunda = candidatas[1];
      const deltaPuntos = (mejor.conf.evidenceConfidence - segunda.conf.evidenceConfidence) * 100;

      // PRECONDICIÓN: ambas hipótesis deben apoyarse en evidencia independiente.
      // Una ventana dominada por una sola actividad no es una hipótesis propia.
      const ambasIndependientes =
        evidenciaIndependiente(mejor.fit.nActividades) &&
        evidenciaIndependiente(segunda.fit.nActividades);

      if (!ambasIndependientes) {
        notaVentana = `Se usó la ventana de ${mejor.fit.ventanaDias} días. ` +
          `La de ${segunda.fit.ventanaDias} días se apoya en ${segunda.fit.nActividades} ` +
          `actividad${segunda.fit.nActividades === 1 ? "" : "es"}: sus esfuerzos de distintas duraciones ` +
          "salen de la misma sesión, así que no aportan evidencia independiente.";
      } else if (deltaPuntos < DELTA_CONFIANZA_DECIDE) {
        // Confianzas comparables: fusionar ponderando por confianza.
        // No es media simple: la hipótesis mejor sostenida pesa más.
        const wA = mejor.conf.evidenceConfidence;
        const wB = segunda.conf.evidenceConfidence;
        const suma = wA + wB;
        if (suma > 0) {
          etpFinal = Math.round((mejor.fit.csPaceSegKm * wA + segunda.fit.csPaceSegKm * wB) / suma);
          // La confianza de la fusión no supera a la mejor individual: fusionar
          // no crea certeza, solo promedia evidencia comparable.
          confFinal = Math.round(((wA * wA + wB * wB) / suma) * 100) / 100;
          notaVentana = `Estimación fusionada de dos ventanas (${mejor.fit.ventanaDias} y ${segunda.fit.ventanaDias} días) ` +
            `con confianzas similares (${Math.round(wA * 100)}% y ${Math.round(wB * 100)}%), ponderando por confianza.`;
        }
      } else {
        notaVentana = `Se usó la ventana de ${mejor.fit.ventanaDias} días por tener mayor confianza ` +
          `(${Math.round(mejor.conf.evidenceConfidence * 100)}% frente a ${Math.round(segunda.conf.evidenceConfidence * 100)}%).`;
      }
    }

    // AMORTIGUACIÓN DEL SALTO (fisiólogo, ago 2026): un salto de ETP se
    // aplica completo solo si la evidencia que lo sostiene está bien
    // anclada en duración (Cob) Y limpia (Q) -- cobertura perfecta no es
    // permiso para aplicar un esfuerzo sucio (deriva cardíaca, calor,
    // pausas) completo; son ejes ortogonales. Se ancla a Cob×Q, NUNCA a
    // evidenceConfidence compuesto: R (recencia) y S (r²/RMSE) pueden subir
    // por razones que nada tienen que ver con qué tan bien anclada está la
    // NUEVA evidencia en el espectro de duraciones, y usar la confianza
    // completa dejaría pasar sin amortiguar justo el caso que originó esta
    // regla (un tramo corto aislado, con recencia y r² altos, sin ancla
    // larga real).
    //
    // factorAmortiguacion = Cob × Q, misma convención multiplicativa que el
    // resto de esta fórmula. Sin ETP anterior (primera estimación del
    // atleta) no hay nada que amortiguar: se aplica completo.
    const factorAmortiguacion = mejor.conf.cobertura * mejor.conf.q;
    let etpAplicado = etpFinal;
    let notaAmortiguacion = "";
    if (etpAnteriorSegPorKm !== null && etpAnteriorSegPorKm > 0 && factorAmortiguacion < 1) {
      etpAplicado = Math.round(etpAnteriorSegPorKm + factorAmortiguacion * (etpFinal - etpAnteriorSegPorKm));
      if (etpAplicado !== etpFinal) {
        notaAmortiguacion = ` El salto se amortiguó (${Math.round(factorAmortiguacion * 100)}% aplicado) ` +
          "porque la evidencia nueva no está bien anclada en duración o no es lo bastante limpia.";
      }
    }

    const fuentes: FuenteEvidencia[] = [{
      nombre: "critical_speed",
      pesoMaximo: PESO_MAX.critical_speed,
      etpSegPorKm: etpAplicado,
      confianza: confFinal,
      pesoEfectivo: 1.0,
    }];

    const incert = evaluarIncertidumbre(
      etpAplicado, confFinal, mejor.fit, fcMax, mejor.conf.edadEfectivaDias,
    );

    return {
      etpSegPorKm: etpAplicado,
      evidenceConfidence: confFinal,
      incertidumbre: incert,
      fuentes,
      desglose: mejor.conf,
      criticalSpeed: {
        // csPaceSegKm es el ajuste CRUDO del modelo, sin amortiguar -- para
        // poder auditar qué dijo Critical Speed antes de que el motor
        // decidiera cuánto de ese salto aplicar de verdad (etpSegPorKm
        // arriba). Si csPaceSegKm != etpSegPorKm, hubo amortiguación.
        csPaceSegKm: mejor.fit.csPaceSegKm,
        wPrimeM: mejor.fit.wPrimeM,
        r2: mejor.fit.r2,
        nPuntos: mejor.fit.nPuntos,
        nActividades: mejor.fit.nActividades,
        ventanaDias: mejor.fit.ventanaDias,
        duracionesUsadas: mejor.fit.duracionesUsadas,
        esfuerzos: mejor.fit.esfuerzos.map((e: MejorEsfuerzo) => ({
          duracionS: e.duracionS, paceSegKm: e.paceSegKm, day: e.day, activityId: e.activityId,
        })),
      },
      razon: (notaVentana ? `${mejor.conf.razon} ${notaVentana}` : mejor.conf.razon) + notaAmortiguacion,
      recomendacion: mejor.conf.recomendacion,
      updated: hoyStr,
      amortiguacion: {
        etpAnteriorSegPorKm,
        etpCrudoSegPorKm: mejor.fit.csPaceSegKm,
        cobertura: mejor.conf.cobertura,
        q: mejor.conf.q,
        factor: factorAmortiguacion,
        etpAplicadoSegPorKm: etpAplicado,
        seAmortiguo: etpAplicado !== etpFinal,
        calculadoEn: hoyMs,
      },
    };
  }

  // --- Ninguna ventana produjo un ajuste válido: SIN EVIDENCIA ---
  // Recuperamos el motivo del rechazo de la ventana más amplia, para explicarlo.
  const ventanaMax = VENTANAS_CS_DIAS[VENTANAS_CS_DIAS.length - 1];
  const enVentana = todos.filter((e) => dias(e.day) <= ventanaMax);
  const res = ajustarCriticalSpeed(consolidarMejores(enVentana), ventanaMax, fcMax, hoyMs);

  const detalle = res.ok ? "" : res.rechazo.detalle;
  const recom = res.ok ? "" : res.rechazo.recomendacion;

  return {
    etpSegPorKm: null,
    evidenceConfidence: 0,
    fuentes: [{
      nombre: "critical_speed",
      pesoMaximo: PESO_MAX.critical_speed,
      etpSegPorKm: null,
      confianza: 0,
    }],
    desglose: null,
    criticalSpeed: null,
    incertidumbre: null,
    razon: detalle || "No hay evidencia suficiente para estimar tu umbral.",
    recomendacion: recom ||
      "Realiza un test de 30 minutos, una carrera de 5 km o 10 km, o un esfuerzo continuo " +
      "de 20-30 minutos a intensidad de umbral.",
    updated: hoyStr,
    amortiguacion: null,
  };
}

// ============================================================================
// FUSIÓN PONDERADA (preparada para cuando haya más de una fuente)
// ============================================================================

/**
 * Fusión ponderada normalizada, según el fisiólogo:
 *
 *      wᵢ = (wᵢᵐᵃˣ · Cᵢ) / Σⱼ(wⱼᵐᵃˣ · Cⱼ)
 *
 * "No hay otra forma correcta. Así nunca importa si una fuente desaparece."
 *
 * NO es un modelo bayesiano — deliberadamente. Un bayesiano mal especificado
 * produce peores resultados que una media ponderada bien diseñada, y no es
 * auditable. Esto sí lo es: cada peso se puede explicar y depurar.
 *
 * Hoy solo hay una fuente, así que esta función devuelve su valor tal cual.
 * Queda lista para cuando existan carrera, tempo y deriva cardíaca.
 */
export function fusionarFuentes(fuentes: FuenteEvidencia[]): {
  etpSegPorKm: number | null;
  confianzaGlobal: number;
  fuentesConPeso: FuenteEvidencia[];
} {
  const validas = fuentes.filter((f) => f.etpSegPorKm !== null && f.confianza > 0);
  if (validas.length === 0) {
    return { etpSegPorKm: null, confianzaGlobal: 0, fuentesConPeso: fuentes };
  }

  // Productos wᵐᵃˣ · C
  const productos = validas.map((f) => f.pesoMaximo * f.confianza);
  const suma = productos.reduce((a, b) => a + b, 0);
  if (suma <= 0) {
    return { etpSegPorKm: null, confianzaGlobal: 0, fuentesConPeso: fuentes };
  }

  // Normalizar
  const conPeso = validas.map((f, i) => ({ ...f, pesoEfectivo: productos[i] / suma }));

  // ETP = media ponderada de las estimaciones
  let etp = 0;
  for (const f of conPeso) etp += (f.etpSegPorKm as number) * (f.pesoEfectivo as number);

  // Confianza global: media de las confianzas ponderada por peso efectivo.
  // Más fuentes coincidentes -> más confianza. Una sola fuente -> su confianza.
  let confGlobal = 0;
  for (const f of conPeso) confGlobal += f.confianza * (f.pesoEfectivo as number);

  return {
    etpSegPorKm: Math.round(etp),
    confianzaGlobal: Math.round(confGlobal * 100) / 100,
    fuentesConPeso: conPeso,
  };
}