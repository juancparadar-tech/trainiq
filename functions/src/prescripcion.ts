/**
 * Threshold — Prescripción por Intensidad Relativa y Precisión del ritmo
 * ============================================================================
 * FILOSOFÍA (coach, jul 2026): el ritmo es una PREDICCIÓN, no una orden.
 * "Threshold admite explícitamente cuándo no sabe." En vez de un pace fijo falso,
 * el motor da un RANGO cuyo ancho refleja cuánto conoce (Prediction Quality), y
 * degrada la prioridad del pace cuando la precisión es baja: el atleta persigue
 * una respuesta fisiológica (RPE/FC), no un número.
 *
 * DECISIÓN CLAVE (coach): el motor trabaja internamente en VELOCIDAD via
 * Intensidad Relativa (IR = v / v_ETP), NO en % de pace. El pace no es lineal
 * (pace = 1/velocidad), así que trabajar en velocidad evita errores al cambiar
 * el ETP. Se convierte a pace SOLO en la salida.
 *
 * REFINAMIENTOS DEL COACH (revisión 9.8/10):
 *  - Mensajes orientados a la ACCIÓN, no al modelo ("qué debo hacer", no "el modelo sabe").
 *  - "Precisión del ritmo" en vez de "Confianza" (confianza suena a algoritmo).
 *  - 5 niveles + estrellas visuales, no 3 categorías (evita saltos bruscos).
 *  - Objetivo en DOS niveles: atleta (propósito) + técnico (estímulo).
 *  - "¿Por qué este rango?": motivos explicables (hoy solo de conocimiento;
 *    la incertidumbre ambiental/recuperación se conectará desde Intervals después).
 *  - VO2: pace ≈ duración > RPE (la duración del intervalo importa tanto como el ritmo).
 * ============================================================================
 */

export type TipoIntensidad = "FC" | "RPE" | "pace" | "duracion";

export interface RangoPace {
  centroSegKm: number;
  minSegKm: number;
  maxSegKm: number;
  centro: string;   // "5:44"
  min: string;      // "5:38"
  max: string;      // "5:50"
}

export interface Prescripcion {
  familia: string;
  // Objetivo en dos niveles (refinamiento #4 del coach)
  objetivoAtleta: string;         // "Mejorar tu capacidad para sostener ritmos exigentes..."
  objetivoTecnico: string;        // "16 min acumulados cerca del umbral"
  prioridadGuia: TipoIntensidad[];
  rangoPace: RangoPace | null;    // null cuando la sesión NO se prescribe por pace (cuestas)
  // Precisión del ritmo (antes "confianza"): 5 niveles + estrellas
  nivelPrecision: number;         // 1..5
  etiquetaPrecision: string;      // "Muy preciso" ... "Evidencia limitada"
  estrellas: string;              // "★★★★☆"
  motivoRango: string[];          // "¿Por qué este rango?" viñetas explicables
  instruccionGuia: string;        // orientada a la ACCIÓN
}

/**
 * TABLA 1 (coach) — Centro del rango en Intensidad Relativa (IR = v/v_ETP).
 * Cuestas: NUNCA pace (cambian la relación velocidad-esfuerzo).
 */
function centroIR(familia: string): [number, number] | null {
  switch (familia) {
    case "facil":      return [0.80, 0.86];
    case "largo":      return [0.82, 0.88];
    case "tempo":      return [0.98, 1.00];
    case "cruise":     return [1.00, 1.02];
    case "intervalos": return [1.05, 1.10];   // hoy "intervalos" se prescribe como VO2
    case "cuestas":    return null;
    default:           return null;
  }
}

/**
 * TABLA 2 (coach) — Ancho del rango como función CONTINUA de la Prediction Quality.
 * ancho(±s/km) = 2 + 18·(1 − C)^1.4. El extremo bajo sube fuerte: 15% = "no sé".
 *
 * incertidumbreEjecucion: 0..1 adicional por condiciones del día (temperatura,
 * viento, desnivel, recuperación). HOY = 0 (stub). Cuando se conecte Intervals/clima,
 * ensancha el rango aunque la PQ sea alta — son fenómenos distintos (coach).
 */
export function anchoPaceSegKm(confidence: number, incertidumbreEjecucion = 0): number {
  const C = Math.max(0, Math.min(1, confidence));
  const base = 2 + 18 * Math.pow(1 - C, 1.4);
  // La incertidumbre de ejecución añade ancho de forma aditiva (0 por ahora).
  const E = Math.max(0, Math.min(1, incertidumbreEjecucion));
  return base + 12 * E;
}

/**
 * TABLA 3 (coach) — Prioridad de guía por tipo de sesión.
 * VO2 (intervalos): pace ≈ duración > RPE (refinamiento #7: la duración importa
 * tanto como el ritmo; el atleta no debe forzar el pace si el estímulo ya cambió).
 */
function prioridadBase(familia: string): TipoIntensidad[] {
  switch (familia) {
    case "facil":
    case "largo":      return ["FC", "RPE", "pace"];
    case "tempo":      return ["RPE", "pace", "FC"];
    case "cruise":     return ["pace", "RPE", "FC"];
    case "intervalos": return ["pace", "duracion", "RPE"];  // VO2
    case "cuestas":    return ["RPE", "duracion"];
    default:           return ["RPE", "FC", "pace"];
  }
}

/**
 * PRECISIÓN DEL RITMO — 5 niveles continuos (refinamientos #1, #6 del coach).
 * Deriva de la Prediction Quality. Da nivel 1..5, etiqueta y estrellas.
 * 5 niveles evitan los saltos bruscos de 3 categorías.
 */
function precisionDe(confidence: number): { nivel: number; etiqueta: string; estrellas: string } {
  const C = Math.max(0, Math.min(1, confidence));
  let nivel: number, etiqueta: string;
  if (C >= 0.80)      { nivel = 5; etiqueta = "Muy preciso"; }
  else if (C >= 0.60) { nivel = 4; etiqueta = "Preciso"; }
  else if (C >= 0.40) { nivel = 3; etiqueta = "Precisión media"; }
  else if (C >= 0.20) { nivel = 2; etiqueta = "Aprendiendo"; }
  else                { nivel = 1; etiqueta = "Evidencia limitada"; }
  const estrellas = "★".repeat(nivel) + "☆".repeat(5 - nivel);
  return { nivel, etiqueta, estrellas };
}

/** Guía fisiológica principal (para redactar la instrucción de acción). */
function guiaPrincipal(familia: string): string {
  const p = prioridadBase(familia).filter((x) => x !== "pace");
  return p[0] === "FC" ? "la frecuencia cardíaca" : p[0] === "duracion" ? "la duración y el esfuerzo" : "el esfuerzo percibido (RPE)";
}

/**
 * Instrucción ORIENTADA A LA ACCIÓN (refinamiento #2 del coach).
 * No habla del modelo; dice qué hacer. Varía de forma gradual con la precisión.
 */
function instruccionAccion(familia: string, nivel: number, tienePace: boolean): string {
  if (!tienePace) {
    return `Guíate por ${guiaPrincipal(familia)}. Esta sesión no se mide por ritmo.`;
  }
  const guia = guiaPrincipal(familia);
  switch (nivel) {
    case 5:
    case 4:
      return `Hoy puedes confiar en el ritmo esperado. Mantente dentro del rango y verifica con ${guia}.`;
    case 3:
      return `Usa el ritmo como guía, pero deja que ${guia} tenga la última palabra si no coinciden.`;
    case 2:
      return `Hoy prioriza el esfuerzo. El ritmo es una referencia — deja que ${guia} marque el ritmo real del día.`;
    default: // 1
      return `Hoy corre por sensación: guíate por ${guia}. El ritmo es solo una referencia amplia mientras seguimos aprendiendo de ti.`;
  }
}

/**
 * "¿Por qué este rango?" — motivos explicables (refinamiento #3 del coach).
 * HOY: solo causas de CONOCIMIENTO (derivadas de la Prediction Quality).
 * FUTURO: causas ambientales/recuperación desde Intervals (temperatura, HRV, sueño).
 */
function motivosDelRango(confidence: number, incertidumbreEjecucion: number): string[] {
  const motivos: string[] = [];
  const C = Math.max(0, Math.min(1, confidence));
  if (C < 0.40) motivos.push("Evidencia reciente de alta calidad limitada sobre tu umbral");
  else if (C < 0.70) motivos.push("Historial reciente moderado: el rango se estrechará con más sesiones");
  else motivos.push("Buen historial reciente: estimación afinada");
  // Stub: cuando se conecte Intervals, aquí entran temperatura/HRV/recuperación.
  if (incertidumbreEjecucion > 0.01) motivos.push("Condiciones del día que aumentan la variabilidad");
  return motivos;
}

/** Objetivo en dos niveles (refinamiento #4 del coach). */
function objetivosDe(familia: string, minTrabajo: number): { atleta: string; tecnico: string } {
  switch (familia) {
    case "facil":
      return { atleta: "Rodar cómodo y construir tu base aeróbica sin acumular fatiga.",
               tecnico: "Carrera suave en zona aeróbica." };
    case "largo":
      return { atleta: "Fortalecer tu resistencia para sostener el esfuerzo durante más tiempo.",
               tecnico: `${minTrabajo} min de esfuerzo aeróbico continuo.` };
    case "tempo":
      return { atleta: "Mejorar tu capacidad para sostener ritmos exigentes durante más tiempo.",
               tecnico: `${minTrabajo} min acumulados cerca del umbral.` };
    case "cruise":
      return { atleta: "Aumentar el tiempo que puedes correr cerca de tu ritmo umbral.",
               tecnico: `${minTrabajo} min cerca del umbral, fraccionados con recuperación parcial.` };
    case "intervalos":
      return { atleta: "Subir tu techo de potencia aeróbica (velocidad máxima sostenible).",
               tecnico: `Esfuerzos cortos exigentes; ${minTrabajo} min de trabajo a alta intensidad.` };
    case "cuestas":
      return { atleta: "Ganar fuerza específica y mejorar tu economía de carrera.",
               tecnico: "Repeticiones en cuesta; fuerza y reclutamiento neuromuscular." };
    default:
      return { atleta: "Sesión de entrenamiento.", tecnico: "" };
  }
}

function fmtPace(segPorKm: number): string {
  const total = Math.round(segPorKm);   // redondear ANTES de partir, evita 5:60
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * Calcula la prescripción completa de una sesión.
 * @param familia         tipo de sesión
 * @param etpSegPorKm     ETP en s/km (velocidad umbral). null si no hay ETP.
 * @param confidence      Prediction Quality [0,1]
 * @param minTrabajo      minutos de trabajo de calidad (para el objetivo técnico)
 * @param incertidumbreEjecucion  [0,1] por condiciones del día. HOY 0 (stub).
 */
export function calcularPrescripcion(
  familia: string,
  etpSegPorKm: number | null,
  confidence: number,
  minTrabajo = 0,
  incertidumbreEjecucion = 0,
): Prescripcion {
  const ir = centroIR(familia);
  const prec = precisionDe(confidence);
  const obj = objetivosDe(familia, minTrabajo);
  let rangoPace: RangoPace | null = null;

  if (ir && etpSegPorKm && etpSegPorKm > 0) {
    // Trabajar en VELOCIDAD. v_ETP = 1000/etpSegPorKm (m/s). IR aplica a velocidad.
    const vETP = 1000 / etpSegPorKm;
    const irCentro = (ir[0] + ir[1]) / 2;
    const vCentro = vETP * irCentro;
    const paceCentroSegKm = 1000 / vCentro;   // convertir a pace SOLO ahora

    const ancho = anchoPaceSegKm(confidence, incertidumbreEjecucion);
    rangoPace = {
      centroSegKm: Math.round(paceCentroSegKm),
      minSegKm: Math.round(paceCentroSegKm - ancho),
      maxSegKm: Math.round(paceCentroSegKm + ancho),
      centro: fmtPace(paceCentroSegKm),
      min: fmtPace(paceCentroSegKm - ancho),
      max: fmtPace(paceCentroSegKm + ancho),
    };
  }

  return {
    familia,
    objetivoAtleta: obj.atleta,
    objetivoTecnico: obj.tecnico,
    prioridadGuia: prioridadBase(familia),
    rangoPace,
    nivelPrecision: prec.nivel,
    etiquetaPrecision: prec.etiqueta,
    estrellas: prec.estrellas,
    motivoRango: motivosDelRango(confidence, incertidumbreEjecucion),
    instruccionGuia: instruccionAccion(familia, prec.nivel, rangoPace !== null),
  };
}

/**
 * ============================================================================
 * ESTRATEGIA DE PRESCRIPCIÓN — escalera de 4 niveles (coach, jul 2026)
 * ============================================================================
 * REGLA ARQUITECTÓNICA que el coach firmó:
 *
 *   "Cuando el modelo detecta una posible infraestimación del ETP con baja
 *    Prediction Quality, NUNCA modifica el ETP mediante factores heurísticos
 *    ni sustituye la estimación por una fuente externa. En su lugar:
 *      1. Mantiene el ETP actual hasta que exista nueva evidencia fisiológica.
 *      2. Cambia la ESTRATEGIA de prescripción: reduce el peso del pace y
 *         aumenta el de RPE y FC.
 *      3. Ensancha el rango esperado según la Prediction Quality.
 *      4. Incrementa la prioridad de obtener evidencia nueva.
 *      5. Usa fuentes externas (Garmin, COROS) solo como evidencia adicional,
 *         nunca como reemplazo directo del modelo."
 *
 * "El motor cambia su estrategia, no su fisiología."
 *
 * Esta función UNIFICA la degradación que antes vivía duplicada en dos sitios
 * con cortes distintos (modoPorConfianza en capacidad.ts usaba 0.70/0.50/0.30;
 * prescripcion.ts usaba 0.60/0.30). Dos módulos decidiendo lo mismo con
 * criterios distintos es la clase de inconsistencia que el coach señala como
 * fuente de paradojas.
 */
export type NivelEstrategia = 1 | 2 | 3 | 4;

export interface EstrategiaPrescripcion {
  nivel: NivelEstrategia;
  /** Compatibilidad con textoEjecucion (capacidad.ts). */
  modo: "ritmo" | "ritmo_con_fc" | "fc_rpe" | "solo_fc_rpe";
  mostrarRitmo: boolean;
  ritmoPrincipal: boolean;
  mostrarFC: boolean;
  fcEsLimite: boolean;
  mostrarRPE: boolean;
  nota: string;
  /** Nivel 4: el motor debe buscar evidencia nueva de forma activa. */
  priorizarRecalibracion: boolean;
}

/**
 * @param confidence   Prediction Quality [0,1]
 * @param sesgoDetectado true si incertidumbre.ts emitió bandera de infraestimación
 */
export function estrategiaPrescripcion(
  confidence: number | null,
  sesgoDetectado = false,
): EstrategiaPrescripcion {
  const C = confidence ?? 1.0;

  // NIVEL 1 — PQ > 60%: el pace es la referencia principal.
  if (C > 0.60) {
    return {
      nivel: 1, modo: "ritmo",
      mostrarRitmo: true, ritmoPrincipal: true,
      mostrarFC: true, fcEsLimite: false, mostrarRPE: false,
      nota: "",
      priorizarRecalibracion: false,
    };
  }

  // NIVEL 2 — PQ 30-60%: pace + RPE juntos.
  if (C >= 0.30) {
    return {
      nivel: 2, modo: "ritmo_con_fc",
      mostrarRitmo: true, ritmoPrincipal: true,
      mostrarFC: true, fcEsLimite: true, mostrarRPE: true,
      nota: "Sigue el ritmo como guía, pero deja que el esfuerzo percibido tenga la última palabra.",
      priorizarRecalibracion: false,
    };
  }

  // NIVEL 4 — PQ < 30% Y sesgo detectado: el ritmo puede estar desplazado.
  // El estímulo se gobierna por respuesta fisiológica, no por un número
  // que el motor sabe que probablemente está mal.
  if (sesgoDetectado) {
    return {
      nivel: 4, modo: "solo_fc_rpe",
      mostrarRitmo: true, ritmoPrincipal: false,
      mostrarFC: true, fcEsLimite: false, mostrarRPE: true,
      nota: "Hoy guíate por tu frecuencia cardíaca y tu esfuerzo. El ritmo es solo orientativo: " +
            "la evidencia disponible sugiere que tu umbral real podría ser más rápido de lo estimado.",
      priorizarRecalibracion: true,
    };
  }

  // NIVEL 3 — PQ < 30% sin sesgo: RPE + FC, pace informativo.
  return {
    nivel: 3, modo: "fc_rpe",
    mostrarRitmo: true, ritmoPrincipal: false,
    mostrarFC: true, fcEsLimite: false, mostrarRPE: true,
    nota: "Guíate por tu frecuencia cardíaca y tu esfuerzo percibido. El ritmo es una referencia.",
    priorizarRecalibracion: false,
  };
}
