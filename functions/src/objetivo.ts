/**
 * Threshold — Modelo de Objetivo (Fase 1)
 * ============================================================================
 * PRINCIPIO DE PRODUCTO: la app SIEMPRE opera con un objetivo. Nunca "mantener
 * por mantener". El objetivo da DIRECCION; sin el, el plan solo sostiene y no
 * construye (causa raiz de que los entrenos no exijan).
 *
 * Dos tipos:
 *  - "carrera": tiene FECHA (ancla de la periodizacion) + distancia + tiempo meta
 *    opcional. La fecha es OBLIGATORIA: sin ella no hay periodizacion posible.
 *  - "forma": progresion por horizonte de semanas, sin carrera. Cuatro metas.
 * ============================================================================
 */

export type TipoObjetivo = "carrera" | "forma";
export type DistanciaPreset = "5k" | "10k" | "21k" | "42k" | "custom";
export type MetaForma = "base_aerobica" | "umbral_velocidad" | "retorno_paron" | "subir_volumen";

export interface Objetivo {
  tipo: TipoObjetivo;

  // ── Si tipo === "carrera" ──
  distanciaKm?: number;              // 5, 10, 21.1, 42.2, o custom
  distanciaPreset?: DistanciaPreset;
  fechaCarrera?: string;             // YYYY-MM-DD — ANCLA de la periodizacion (obligatoria para carrera)
  tiempoMetaSeg?: number | null;     // opcional; null hasta que lo defina -> alimenta Goal Readiness

  // ── Si tipo === "forma" ──
  metaForma?: MetaForma;
  horizonteSemanas?: number;         // default 12

  // ── Comun ──
  incompleto?: boolean;              // true si migrado desde carrera vieja sin fecha; el front debe pedir datos
  creadoEn?: number;
  actualizadoEn?: number;
}

/** Distancia en km para cada preset (custom se toma de distanciaKm). */
export const KM_POR_PRESET: Record<Exclude<DistanciaPreset, "custom">, number> = {
  "5k": 5, "10k": 10, "21k": 21.1, "42k": 42.2,
};

export const HORIZONTE_FORMA_DEFAULT = 12;

/**
 * Valida un objetivo. Devuelve null si es valido, o un mensaje accionable.
 * La fecha es obligatoria para carrera; el tiempo meta NO.
 */
export function validarObjetivo(o: Objetivo | null | undefined): string | null {
  if (!o || typeof o.tipo !== "string") {
    return "Falta tu objetivo. Configura tu plan para empezar.";
  }
  if (o.incompleto) {
    return "Tu objetivo de carrera necesita fecha y distancia. Completalos para generar tu plan.";
  }
  if (o.tipo === "carrera") {
    if (!o.fechaCarrera || !/^\d{4}-\d{2}-\d{2}$/.test(o.fechaCarrera)) {
      return "Tu carrera necesita una fecha (es el ancla de tu plan).";
    }
    if (new Date(o.fechaCarrera + "T12:00:00Z").getTime() < Date.now()) {
      return "La fecha de tu carrera ya paso. Define una carrera futura.";
    }
    const km = distanciaObjetivoKm(o);
    if (!km || km <= 0) {
      return "Tu carrera necesita una distancia.";
    }
    return null;
  }
  if (o.tipo === "forma") {
    const metas: MetaForma[] = ["base_aerobica", "umbral_velocidad", "retorno_paron", "subir_volumen"];
    if (!o.metaForma || !metas.includes(o.metaForma)) {
      return "Elige que quieres construir: base, umbral, retorno o volumen.";
    }
    return null;
  }
  return "Tipo de objetivo no reconocido.";
}

/** Distancia efectiva en km (resuelve preset o custom). */
export function distanciaObjetivoKm(o: Objetivo): number | null {
  if (o.distanciaPreset && o.distanciaPreset !== "custom") {
    return KM_POR_PRESET[o.distanciaPreset];
  }
  return typeof o.distanciaKm === "number" ? o.distanciaKm : null;
}

/** Semanas hasta la carrera (para periodizacion). null si no aplica. */
export function semanasHastaCarrera(o: Objetivo, hoy = new Date()): number | null {
  if (o.tipo !== "carrera" || !o.fechaCarrera) return null;
  const ms = new Date(o.fechaCarrera + "T12:00:00Z").getTime() - hoy.getTime();
  if (ms < 0) return 0;
  return Math.ceil(ms / (7 * 86400000));
}

/**
 * MIGRACION del modelo viejo -> nuevo.
 * Modelo viejo: { tipo: "mantener"|"volumen"|"carrera"|"resistencia", metaVolumenSemanalKm? }
 * Beta que ya tienen config guardada NO deben romperse al desplegar.
 */
export function migrarObjetivo(viejo: any): Objetivo {
  const ahora = Date.now();
  // Ya esta en formato nuevo (tiene metaForma o fechaCarrera o distanciaPreset)
  if (viejo && (viejo.metaForma || viejo.fechaCarrera || viejo.distanciaPreset || viejo.incompleto)) {
    return viejo as Objetivo;
  }
  const tipoViejo = viejo?.tipo;
  switch (tipoViejo) {
    case "mantener":
    case "volumen":
      return { tipo: "forma", metaForma: "subir_volumen", horizonteSemanas: HORIZONTE_FORMA_DEFAULT, creadoEn: ahora, actualizadoEn: ahora };
    case "resistencia":
      return { tipo: "forma", metaForma: "base_aerobica", horizonteSemanas: HORIZONTE_FORMA_DEFAULT, creadoEn: ahora, actualizadoEn: ahora };
    case "carrera":
      // El modelo viejo de carrera NO guardaba fecha/distancia. No inventamos datos:
      // se marca incompleto y el front pide al atleta completar.
      return { tipo: "carrera", incompleto: true, creadoEn: ahora, actualizadoEn: ahora };
    default:
      // Sin objetivo reconocible -> forma base como punto de partida seguro.
      return { tipo: "forma", metaForma: "base_aerobica", horizonteSemanas: HORIZONTE_FORMA_DEFAULT, creadoEn: ahora, actualizadoEn: ahora };
  }
}
