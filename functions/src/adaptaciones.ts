/**
 * Threshold — Adaptaciones fisiológicas (Fase 2 pragmática)
 * ============================================================================
 * NORTE (visión del coach, jul 2026): que Threshold sea un "motor de optimización
 * fisiológica". Cada sesión se describe por las ADAPTACIONES que produce (un
 * vector), y el objetivo selecciona una "adaptación objetivo", no una receta.
 * El motor elige la sesión que mejor desarrolla esa adaptación al menor coste.
 *
 * ESTA FASE (pragmática): todavía NO optimizamos con un modelo multidimensional
 * del atleta (no medimos su VO2 vs umbral por separado — eso es Fase 3-4). Pero:
 *   1. Definimos los VECTORES de cada sesión (la tubería para el optimizador futuro).
 *   2. El objetivo prioriza adaptaciones con reglas EXPLÍCITAS, SIN ROTACIÓN.
 *      (El coach fue firme: las adaptaciones no rotan; las necesidades cambian.)
 *
 * Los valores v1 son estimaciones fisiológicas razonables derivadas de la
 * respuesta del coach. NO están calibrados con datos — el coach los afina luego.
 * ============================================================================
 */
import { Familia } from "./planner";
import { Objetivo } from "./objetivo";

/** Dimensiones de adaptación que el coach nombró. */
export interface VectorAdaptacion {
  base: number;          // base aeróbica
  umbral: number;        // tolerancia al umbral (lactato/CS)
  vo2: number;           // potencia aeróbica
  economia: number;      // economía de carrera
  neuromuscular: number; // fuerza/reclutamiento
  fatiga: number;        // coste fisiológico inducido (no es beneficio; es precio)
}

/**
 * Menú de sesiones con su vector de adaptación (v1 provisional).
 * Cada familia mapea a lo que el motor YA sabe producir. Cuando el coach pida
 * "cruise intervals" o "hill sprints" como tipos propios, se añaden aquí y en
 * el generador de sesiones — por ahora se mapean a familias existentes.
 */
export const VECTORES_SESION: Record<Familia, VectorAdaptacion> = {
  facil:      { base: 0.80, umbral: 0.10, vo2: 0.00, economia: 0.20, neuromuscular: 0.05, fatiga: 0.15 },
  largo:      { base: 0.95, umbral: 0.20, vo2: 0.00, economia: 0.35, neuromuscular: 0.10, fatiga: 0.45 },
  tempo:      { base: 0.35, umbral: 0.85, vo2: 0.20, economia: 0.35, neuromuscular: 0.10, fatiga: 0.55 },
  // "intervalos" en Threshold hoy se prescribe en Z3-Z4 (umbral), no VO2 puro:
  // funciona como los "cruise intervals" que pidió el coach.
  intervalos: { base: 0.30, umbral: 0.75, vo2: 0.45, economia: 0.25, neuromuscular: 0.25, fatiga: 0.60 },
  // "cuestas" cumple el papel de "hill sprints": fuerza/neuromuscular + economía.
  cuestas:    { base: 0.25, umbral: 0.35, vo2: 0.30, economia: 0.50, neuromuscular: 0.75, fatiga: 0.55 },
  descanso:   { base: 0.00, umbral: 0.00, vo2: 0.00, economia: 0.00, neuromuscular: 0.00, fatiga: 0.00 },
};

/** Familias de calidad candidatas (excluye fácil/largo/descanso). */
const CALIDAD: Familia[] = ["tempo", "intervalos", "cuestas"];

/**
 * Perfil de cada objetivo: qué adaptación PRIORIZA y qué sesiones permite.
 * Reglas explícitas derivadas de la respuesta del coach. SIN ROTACIÓN.
 */
export interface PerfilObjetivo {
  /** Dimensión de adaptación prioritaria (la que el objetivo busca maximizar). */
  prioridad: keyof VectorAdaptacion;
  /** Familias de calidad permitidas para este objetivo (en orden de preferencia). */
  calidadPermitida: Familia[];
  /** Cuántos duros por semana como MÁXIMO (modula numDuros). null = usar default del motor. */
  maxDurosSemana: number | null;
  /** Nota fisiológica para el ledger / explicación. */
  nota: string;
}

/**
 * Mapa objetivo -> perfil. Por ahora implementamos umbral_velocidad completo;
 * los otros quedan con un perfil base sensato hasta que el coach los afine.
 */
export function perfilDeObjetivo(obj: Objetivo | null | undefined): PerfilObjetivo {
  const meta = obj?.tipo === "forma" ? obj.metaForma : (obj?.tipo === "carrera" ? "carrera" : null);

  switch (meta) {
    case "umbral_velocidad":
      // Coach: priorizar tempo + cruise intervals + hill sprints; VO2 solo si limita.
      // NOTA v1: la familia "intervalos" del motor se prescribe como VO2 (Z4-Z5),
      // que NO es lo que el coach quiere para umbral. Hasta que exista una familia
      // "cruise intervals" (intervalos a ritmo de umbral, Z3-Z4) propia, usamos
      // SOLO tempo + cuestas para umbral. Asi el plan no mete VO2 indebido.
      return {
        prioridad: "umbral",
        calidadPermitida: ["tempo", "cuestas"],
        maxDurosSemana: null, // permite 2 con >=5 dias
        nota: "Énfasis en umbral: tempo (principal) y cuestas (fuerza). Sin VO2 (pendiente crear cruise intervals).",
      };

    case "base_aerobica":
      // Coach: 90-95% Z2 + strides + tempo muy corto ocasional. Nunca VO2/intervalos.
      return {
        prioridad: "base",
        calidadPermitida: ["cuestas"], // strides/fuerza suave, NO tempo (coach: Z2 + strides)
        maxDurosSemana: 1,
        nota: "Base aeróbica: casi todo Z2, estímulo neuromuscular suave (cuestas como proxy de strides).",
      };

    case "retorno_paron":
      // Coach: progresión por criterios, no calendario. En esta fase, conservador.
      return {
        prioridad: "base",
        calidadPermitida: ["cuestas"],
        maxDurosSemana: 1,
        nota: "Retomar: conservador, estímulo neuromuscular suave (cuestas), sin tempo.",
      };

    case "subir_volumen":
      return {
        prioridad: "base",
        calidadPermitida: ["tempo", "cuestas"],
        maxDurosSemana: 1,
        nota: "Subir volumen: prioridad a la duración, calidad moderada.",
      };

    default:
      // Carrera o sin objetivo: perfil neutro (se refinará en la fase de periodización).
      return {
        prioridad: "umbral",
        calidadPermitida: ["tempo", "intervalos", "cuestas"],
        maxDurosSemana: null,
        nota: "Perfil neutro.",
      };
  }
}

/**
 * Selecciona la familia de calidad que MEJOR sirve la adaptación prioritaria del
 * objetivo, entre las permitidas. Reemplaza a familiaCalidadRotada (sin rotación).
 *
 * @param obj      objetivo del atleta
 * @param excluir  familias ya usadas esta semana (para no repetir la misma calidad
 *                 si hay 2 duros) — permite variedad SIN rotar por calendario.
 */
export function seleccionarCalidad(obj: Objetivo | null | undefined, excluir: Familia[] = []): Familia {
  const perfil = perfilDeObjetivo(obj);
  const candidatas = perfil.calidadPermitida.filter((f) => !excluir.includes(f));
  const pool = candidatas.length > 0 ? candidatas : perfil.calidadPermitida;

  // Elegir la que maximiza la adaptación prioritaria (su valor en el vector).
  let mejor = pool[0];
  let mejorValor = -1;
  for (const f of pool) {
    const v = VECTORES_SESION[f][perfil.prioridad];
    if (v > mejorValor) { mejorValor = v; mejor = f; }
  }
  return mejor;
}

/** Máximo de duros por semana según el objetivo (o null para usar el default del motor). */
export function maxDurosDeObjetivo(obj: Objetivo | null | undefined): number | null {
  return perfilDeObjetivo(obj).maxDurosSemana;
}
