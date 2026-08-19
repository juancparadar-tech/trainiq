/**
 * Threshold — "Por qué tu plan prioriza esto" (vista del atleta)
 * ============================================================================
 * El coach ya ve el ranking completo de ejes en la consola de admin
 * (`panelSombra`, con prioridad/ventana/confianza en crudo). El atleta no
 * necesita esos números — necesita una frase que le explique la decisión.
 *
 * Este módulo es la traducción, no un cálculo nuevo: toma el `ranking` que
 * ya produce `rankear()` (motorV3.ts, la misma decisión que escribe el plan
 * real vía `escribirPlanV3`) y lo convierte en 1-2 frases en español llano,
 * sin "prioridad 0.445", sin "confianza 0.75", sin jerga de ejes en inglés.
 *
 * Principio de la sección 27 del brief del coach: la complejidad vive
 * debajo. El atleta ve "Esta semana trabajamos tu resistencia a la fatiga"
 * y puede expandir a una frase más si quiere, nunca el número crudo.
 */

import { Eje } from "./perfil";

// ============================================================================
// NOMBRES EN LENGUAJE LLANO (distintos de EJE_NOM del admin, que es jerga
// abreviada para un coach — aquí no hay abreviaturas ni símbolos técnicos)
// ============================================================================

export const EJE_NOMBRE_ATLETA: Record<Eje, string> = {
  base: "tu resistencia base",
  umbral: "tu ritmo de umbral",
  vo2: "tu potencia aeróbica",
  velocidad: "tu velocidad",
  economia: "tu economía de carrera",
  durabilidad: "tu aguante en la distancia completa",
  resistFatiga: "tu resistencia a la fatiga en el tramo final",
};

/** Motivo dominante (de rankear()) traducido a una frase para el atleta. */
const RAZON_ATLETA: Record<string, (eje: Eje) => string> = {
  "es la brecha más grande": (eje) =>
    `es donde tienes más margen de mejora ahora mismo respecto a lo que necesitas para tu carrera.`,
  "pesa mucho para esta prueba": (eje) =>
    `es lo más importante para el tipo de carrera que preparas, en este momento del plan.`,
  "ya no queda tiempo para que adapte": (eje) =>
    `queda poco tiempo para trabajarlo antes de tu carrera, así que toca priorizarlo ya.`,
  "apenas se mide, así que compite amortiguado": (eje) =>
    `el motor todavía no tiene suficiente evidencia sobre este eje: esta semana también sirve para conocerlo mejor.`,
  "está cubierto": (eje) =>
    `vas bien encaminado en el resto, así que este es el que más suma ahora.`,
};

function abandonadoRegex(porque: string): RegExp {
  return /^abandonado hace/;
}

export interface RankingSimple {
  eje: Eje;
  prioridad: number;
}

export interface MiEnfoque {
  ejeNombre: string;
  mensaje: string;
  /** Segundo eje, si existe, solo el nombre — para "y también un poco de…". */
  segundoEjeNombre: string | null;
}

/**
 * Traduce el ranking completo a la explicación que ve el atleta. Nunca
 * expone números crudos: si el ranking viene vacío o inválido, devuelve
 * null — silencio es mejor que un mensaje inventado.
 */
export function explicarEnfoque(ranking: RankingSimple[], porqueTop: string | null): MiEnfoque | null {
  if (!ranking || !ranking.length) return null;
  const top = ranking[0];
  const nombre = EJE_NOMBRE_ATLETA[top.eje];
  if (!nombre) return null;

  let razon = "es lo que más suma a tu preparación esta semana.";
  if (porqueTop) {
    if (abandonadoRegex(porqueTop).test(porqueTop)) {
      razon = "llevas un tiempo sin trabajarlo directamente, así que toca retomarlo.";
    } else if (RAZON_ATLETA[porqueTop]) {
      razon = RAZON_ATLETA[porqueTop](top.eje);
    }
  }

  const segundo = ranking[1] ? EJE_NOMBRE_ATLETA[ranking[1].eje] : null;

  return {
    ejeNombre: nombre,
    mensaje: `Esta semana tu plan prioriza ${nombre}: ${razon}`,
    segundoEjeNombre: segundo,
  };
}
