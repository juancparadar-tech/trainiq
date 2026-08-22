/**
 * CONFIGURACIÓN FIRMADA DEL MOTOR v3
 * ---------------------------------------------------------------------------
 * Todos los valores fisiológicos en un solo sitio. Son los defectos: el
 * documento `config/motorV3` de Firestore los sobrescribe sin desplegar.
 *
 * Cada bloque lleva la referencia de la firma que lo autoriza. Si un número no
 * tiene referencia, es de ingeniería y se puede tocar sin consultar.
 *
 * Ubicación: functions/src/motorConfig.ts
 */

import { Eje } from "./perfil";

export type Evento = "5K" | "10K" | "21K" | "32K" | "42K" | "MANTENER" | "RETOMAR";

/* ------------------------------------------------------------------ *
 * F-35 · Factor de Escalado de Volumen (VSF)
 *
 * Dos conceptos que estaban mezclados y ahora van separados:
 *
 *   - El EVENTO define el volumen semanal de referencia. La distancia queda
 *     representada aquí, y solo aquí.
 *   - El ATLETA lo escala según su capacidad real.
 *
 * El factor NO multiplica el tiempo objetivo de la prueba: eso contaba la
 * distancia dos veces —el tiempo de carrera ya crece con ella— e inflaba la
 * carga hasta lo absurdo. El nombre viejo, «factor de base», invitaba
 * justamente a ese error.
 * ------------------------------------------------------------------ */

/** Volumen semanal de referencia en Z1–Z2, por evento. */
export const VOLUMEN_REFERENCIA_MIN: Record<Evento, number> = {
  MANTENER: 180,
  RETOMAR: 150,
  "5K": 240,
  "10K": 300,
  "21K": 360,
  "32K": 450,
  "42K": 540,
};

/** VSF por perfil del atleta. No depende de la distancia. */
export const VSF: Record<PerfilAtleta, number> = {
  muyPrincipiante: 0.75,
  principiante: 0.85,
  intermedio: 1.00,
  avanzado: 1.10,
  altoRendimiento: 1.20,
};

export type PerfilAtleta =
  | "muyPrincipiante" | "principiante" | "intermedio" | "avanzado" | "altoRendimiento";

/**
 * Perfil derivado, no preguntado.
 *
 * La carga crónica manda porque es lo único medido de verdad; los años de
 * entrenamiento y los días disponibles solo corrigen. Un atleta con CTL alta
 * pero tres días a la semana no es «avanzado» a efectos de volumen: no le
 * caben las sesiones.
 */
export function perfilDe(
  ctl: number | null,
  aniosEntrenando: number | null,
  diasDisponibles: number,
  volumenSemanalMin?: number | null,
): PerfilAtleta {
  // Sin CTL, el volumen semanal real es un sustituto razonable: alguien que
  // hace dos horas de Z1-Z2 a la semana no es «muy principiante» aunque no
  // tengamos su carga crónica calculada. Sin este respaldo, cualquier fallo al
  // leer el estado hundía a todos los atletas al escalón más bajo y el volumen
  // requerido salía mal para todos.
  let puntos: number;
  if (ctl !== null && ctl > 0) {
    puntos = ctl < 20 ? 0 : ctl < 35 ? 1 : ctl < 50 ? 2 : ctl < 70 ? 3 : 4;
  } else if (volumenSemanalMin && volumenSemanalMin > 0) {
    const v = volumenSemanalMin;
    puntos = v < 90 ? 0 : v < 180 ? 1 : v < 300 ? 2 : v < 420 ? 3 : 4;
  } else {
    puntos = 1;   // sin datos, principiante y no el extremo
  }

  if (aniosEntrenando !== null) {
    if (aniosEntrenando < 1) puntos -= 1;
    else if (aniosEntrenando >= 5) puntos += 1;
  }
  // Con menos de cuatro días no hay sitio para el volumen de un perfil alto.
  if (diasDisponibles <= 3) puntos = Math.min(puntos, 2);

  const escala: PerfilAtleta[] = [
    "muyPrincipiante", "principiante", "intermedio", "avanzado", "altoRendimiento",
  ];
  return escala[Math.max(0, Math.min(4, puntos))];
}

/** Minutos semanales en Z1–Z2 que exige el objetivo, ya escalados al atleta. */
export function baseRequerida(evento: Evento, perfil: PerfilAtleta): number {
  return Math.round(VOLUMEN_REFERENCIA_MIN[evento] * VSF[perfil]);
}


/* ------------------------------------------------------------------ *
 * F-52 · Requisitos del objetivo
 *
 * Dos umbrales por evento: el mínimo con el que se completa la prueba y el
 * óptimo con el que se desarrolla el potencial. La distancia entre lo que el
 * atleta puede hacer y esto es la «cobertura del objetivo».
 *
 * El VSF de F-35 escala el volumen —un principiante no necesita los mismos
 * kilómetros que un avanzado— pero NO escala igual todo: las sesiones son
 * discretas y la tirada larga tiene techo, porque ni un élite hace 40 km antes
 * de un maratón.
 * ------------------------------------------------------------------ */
export interface Requisito {
  sesionesIdeal: number;
  sesionesMin: number;
  kmIdeal: number;
  kmMin: number;
  /** Por nivel, en km. No se escala con VSF: tiene techo fisiológico. */
  largaPorNivel: Record<PerfilAtleta, number>;
}

export const REQUISITOS: Record<string, Requisito> = {
  "5K": {
    sesionesIdeal: 4, sesionesMin: 3, kmIdeal: 35, kmMin: 22,
    largaPorNivel: { muyPrincipiante: 8, principiante: 10, intermedio: 11, avanzado: 12, altoRendimiento: 13 },
  },
  "10K": {
    sesionesIdeal: 4, sesionesMin: 3, kmIdeal: 42, kmMin: 27,
    largaPorNivel: { muyPrincipiante: 10, principiante: 12, intermedio: 14, avanzado: 15, altoRendimiento: 16 },
  },
  "21K": {
    sesionesIdeal: 4, sesionesMin: 3, kmIdeal: 55, kmMin: 32,
    largaPorNivel: { muyPrincipiante: 15, principiante: 17, intermedio: 19, avanzado: 20, altoRendimiento: 22 },
  },
  "32K": {
    sesionesIdeal: 5, sesionesMin: 4, kmIdeal: 65, kmMin: 40,
    largaPorNivel: { muyPrincipiante: 20, principiante: 23, intermedio: 26, avanzado: 28, altoRendimiento: 30 },
  },
  "42K": {
    sesionesIdeal: 5, sesionesMin: 4, kmIdeal: 77, kmMin: 50,
    largaPorNivel: { muyPrincipiante: 24, principiante: 27, intermedio: 30, avanzado: 32, altoRendimiento: 34 },
  },
};

/** Requisito ajustado al nivel del atleta. */
export function requisitoDe(evento: string, perfil: PerfilAtleta): Requisito | null {
  const r = REQUISITOS[evento];
  if (!r) return null;
  // F-35: el VSF (escalado de volumen por perfil) vive SOLO en baseRequerida,
  // donde la firma lo ubica. Aqui los km/sesiones ideales quedan como la
  // referencia ABSOLUTA del evento, sin re-escalar por perfil. Aplicar el VSF
  // aqui tambien era doble conteo: baseRequerida ya escala el volumen que
  // alimenta las capacidades, y coberturaDe comparaba el km real del atleta
  // (sin VSF) contra un kmIdeal inflado por VSF. El perfil se refleja en la
  // tirada larga via largaPorNivel (que tiene techo fisiologico, no VSF).
  return {
    sesionesIdeal: r.sesionesIdeal,
    sesionesMin: r.sesionesMin,
    kmIdeal: r.kmIdeal,
    kmMin: r.kmMin,
    largaPorNivel: r.largaPorNivel,
  };
}

/* ------------------------------------------------------------------ *
 * F-36 · Relación umbral ↔ capacidad aeróbica
 *
 * El ritmo de umbral se sostiene en torno al 88-92 % de la capacidad aeróbica
 * máxima. Se firma el extremo conservador para no sobreestimar el umbral.
 * No depende del atleta en la v1.
 * ------------------------------------------------------------------ */
export const THRESHOLD_TO_AEROBIC_RATIO = 0.88;

/* ------------------------------------------------------------------ *
 * F-37 · Márgenes sobre el ritmo objetivo
 *
 * Capacidad adicional que el atleta debe tener por encima de su ritmo meta.
 * Cuanto más corta la prueba, más margen hace falta.
 * ------------------------------------------------------------------ */
export const MARGEN: Record<Evento, { velocidad: number; vo2: number }> = {
  "5K": { velocidad: 0.25, vo2: 0.15 },
  "10K": { velocidad: 0.20, vo2: 0.12 },
  "21K": { velocidad: 0.15, vo2: 0.10 },
  "32K": { velocidad: 0.10, vo2: 0.08 },
  "42K": { velocidad: 0.08, vo2: 0.05 },
  MANTENER: { velocidad: 0.15, vo2: 0.10 },
  RETOMAR: { velocidad: 0.15, vo2: 0.10 },
};

/* ------------------------------------------------------------------ *
 * F-44 · Exponentes de progresión
 *
 * avance(eje) = (transcurrido / total) ^ k
 *   k < 1  exige pronto y se aplana
 *   k > 1  tolera ir por detrás hasta el final
 * ------------------------------------------------------------------ */
export const K_PROGRESION: Record<Eje, number> = {
  velocidad: 0.35,      // se mantiene todo el ciclo, nunca desaparece
  base: 0.55,           // se construye desde el principio
  economia: 0.70,       // se trabaja todo el año, sin saltos
  umbral: 0.90,         // casi lineal; eje dominante gran parte del ciclo
  vo2: 1.10,            // crece en fase media
  durabilidad: 1.35,    // importa en la segunda mitad
  resistFatiga: 1.60,   // muy específica, solo cerca del objetivo
};

/* ------------------------------------------------------------------ *
 * F-40 · Ventanas y vidas medias
 *
 * Base a 56 días: compromiso entre la base funcional, que se pierde en unas
 * seis semanas, y la estructural, que aguanta tres meses. Mientras el motor
 * maneje una sola variable de base, 56 mantiene la sensibilidad a varias
 * semanas parado sin destruirla demasiado rápido.
 * ------------------------------------------------------------------ */
export const VENTANA_DIAS: Record<Eje, number> = {
  base: 90, umbral: 90, durabilidad: 120, vo2: 60,
  velocidad: 45, resistFatiga: 120, economia: 90,
};

export const VIDA_MEDIA_DIAS: Record<Eje, number> = {
  velocidad: 14, vo2: 21, umbral: 28, resistFatiga: 42,
  base: 56, durabilidad: 56, economia: 56,
};

/* ------------------------------------------------------------------ *
 * F-41 · Evidencia mínima para que un eje exista
 * ------------------------------------------------------------------ */
export const EVIDENCIA_MINIMA: Record<Eje, number> = {
  umbral: 2, durabilidad: 2, resistFatiga: 2,
  vo2: 2, velocidad: 2, base: 3, economia: 4,
};

/* ------------------------------------------------------------------ *
 * F-50 · Frecuencia mínima de mantenimiento
 *
 * Días máximos entre estímulos, aunque la brecha sea pequeña y el eje no gane
 * la prioridad. Evita que una capacidad se deteriore del todo porque el
 * algoritmo dejó de mirarla.
 *
 * Es lo que hace que el límite de dos ejes activos no destruya los otros
 * cinco: el mantenimiento se embebe en sesiones existentes y no gasta
 * presupuesto de tiempo.
 * ------------------------------------------------------------------ */
export const FRECUENCIA_MAX_DIAS: Record<Eje, number> = {
  base: 4,              // 2 sesiones por semana
  durabilidad: 8,       // una tirada larga semanal
  economia: 8,          // una sesión semanal
  umbral: 10,           // una cada 7-10 días
  velocidad: 14,        // una cada 10-14 días
  vo2: 21,              // una cada 14-21 días
  resistFatiga: 18,     // cada 2-3 semanas según la fase
};

/* ------------------------------------------------------------------ *
 * Prioridad, confianza y umbrales de decisión
 * (firmados en las vueltas anteriores)
 * ------------------------------------------------------------------ */
export const PESOS_PRIORIDAD = { brecha: 0.44, evento: 0.31, entrenabilidad: 0.25 };
export const PISO_CONFIANZA = 0.50;
export const CURVA_ORDEN = 0.75;

export const CONFIANZA = { pleno: 1.0, pocas: 0.75, proxy: 0.60, piso: 0.50 };

/**
 * Cortes de desacople · PROVISIONALES (v1.0).
 *
 * Con tres lecturas no hay base estadística para fijarlos. Se promoverán a
 * definitivos cuando se validen sobre 50-100 tiradas de la cohorte beta,
 * separadas por banda de duración, y demuestren VALOR PREDICTIVO: que un
 * desacople alto anticipe caída de rendimiento o peor ejecución de las
 * sesiones siguientes. Describir la distribución no basta.
 *
 * Hasta entonces son configuración calibrable, no fisiología firmada.
 */
export const DESACOPLE = {
  buena: 5, aceptable: 8, minMin: 60, idealMin: 75,
  estado: "provisional-v1.0",
};

/** F-48 · Alta de una brecha: baja y sostenida, y además bien medida. */
export const ALTA_BRECHA = { umbral: 0.10, semanas: 2, confianzaMin: 0.6 };

/**
 * F-51 · Umbral de observabilidad.
 *
 * Por debajo de esta confianza un eje NO puede ser el eje principal de
 * entrenamiento: su brecha no significa déficit, significa desconocimiento.
 * Lo que sí puede es ganar la prioridad de OBSERVACIÓN, que produce una sesión
 * cuyo objetivo es medirlo.
 *
 * Sin esta regla, un eje que nunca se ha medido entra con brecha 1,00 y puede
 * arrastrar el plan entero hacia una carencia que no está demostrada.
 */
export const UMBRAL_OBSERVABILIDAD = 0.45;

/** F-49 · Con poca confianza y brecha grande, primero se mide. */
export const RECALIBRAR = { confianzaMax: 0.30, brechaMin: 0.40, maxPorSemana: 1 };

/** F-45 · Alcanzabilidad: margen entre lo posible y lo necesario. */
export const ALCANZABILIDAD = { alcanzable: 1.15, marginal: 0.90 };

/** Techos de rampa por eje: múltiplo de la crónica del propio eje. */
export const ACR_MAX: Record<Eje, number> = {
  base: 1.15, umbral: 1.20, vo2: 1.15, velocidad: 1.25,
  economia: 1.20, durabilidad: 1.10, resistFatiga: 1.10,
};

/** Dosis mínima para arrancar un eje desde cero (evita multiplicar por cero). */
export const SEMILLA: Record<Eje, number> = {
  base: 60, umbral: 12, vo2: 6, velocidad: 40 / 60,
  economia: 1, durabilidad: 45, resistFatiga: 10,
};

/** Estabilidad del eje primario. */
export const ESTABILIDAD = {
  compromisoSemanas: 2,
  ultimoCuartoSemanas: 1,
  readinessExtremo: { dias: 3, umbral: -25, umbralUnico: -35 },
};

/** Taper: curva de dosis, remuestreada nunca truncada. */
/**
 * TAPER.dias: 12 -> 21 (ago 2026, benchmark real contra Runna).
 *
 * El atleta comparó su plan (Threshold) contra un plan real de Runna para
 * la MISMA carrera, con la MISMA disponibilidad (3 días/semana). Runna
 * pone su tirada más larga (a distancia completa) 6 semanas antes de la
 * carrera y BAJA gradualmente las 3-4 semanas siguientes (21→19→16→12 km).
 * Con TAPER.dias=12 (menos de 2 semanas), Threshold sostenía casi el pico
 * hasta el filo mismo del taper -- sin margen real de asimilación entre el
 * esfuerzo más grande del plan y la carrera.
 *
 * 21 días (3 semanas) no es una cifra firmada por el fisiólogo -- es la
 * inferencia razonable más cercana al patrón observado en la comparación
 * real. curva se remuestrea sobre esta duración (ver factorTaper), así que
 * alargar `dias` ya reparte el mismo descenso 100->50% en más días, sin
 * tocar la curva en sí.
 */
export const TAPER = {
  dias: 21,
  curva: [100, 95, 92, 88, 84, 80, 76, 72, 68, 64, 60, 56, 52, 50],
  intensidadIntacta: true,
};

/**
 * Fracción de carga permitida según cuántos días faltan para la carrera,
 * remuestreando TAPER.curva sobre una VENTANA cualquiera de días -- nunca se
 * trunca la curva, dure la ventana lo que dure (ver el comentario original
 * en dosisPermitida, motorV3.ts). ÚNICA fuente de la forma de la curva:
 * factorTaper (ventana = TAPER.dias, para la semana en curso y el taper de
 * las semanas futuras) y el descenso post-pico de la tirada larga en
 * escribirPlanV3 (ventana = pico-hasta-carrera) comparten esta misma forma,
 * solo estirada sobre ventanas distintas.
 *
 * 1.00 fuera de la ventana (diasRestantes > ventanaDias).
 */
export function factorEnVentana(diasRestantes: number, ventanaDias: number): number {
  if (diasRestantes > ventanaDias) return 1;
  const d = Math.max(1, Math.min(ventanaDias, diasRestantes));
  const idx = Math.round(((ventanaDias - d) / (ventanaDias - 1)) * (TAPER.curva.length - 1));
  return TAPER.curva[Math.max(0, Math.min(TAPER.curva.length - 1, idx))] / 100;
}

/** factorEnVentana() con la ventana firmada del taper (TAPER.dias). */
export function factorTaper(diasRestantes: number): number {
  return factorEnVentana(diasRestantes, TAPER.dias);
}
