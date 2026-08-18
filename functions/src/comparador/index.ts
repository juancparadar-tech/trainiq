/**
 * Threshold — Comparador Planeado vs Ejecutado
 * ------------------------------------------------------------------
 * Empareja un entreno planeado con la actividad de Strava del mismo día
 * (por fecha + tipo carrera) y evalúa si se cumplió la INTENCIÓN del entreno:
 * distancia, duración y sobre todo la distribución por zonas de intensidad.
 * Devuelve un grado (completo/parcial/diferente) + explicación en lenguaje natural.
 */

import { EntrenoDia } from "../planner";

export type GradoComparacion = "completo" | "parcial" | "diferente" | "no_ejecutado";

export interface ActividadEjecutada {
  fecha: string;          // YYYY-MM-DD
  sport: string;          // "run", etc.
  distanciaM: number;
  movingTimeS: number;
  hrStream?: number[];    // FC momento a momento (si existe)
  relativeEffort?: number | null;
}

export interface ResultadoComparacion {
  grado: GradoComparacion;
  titulo: string;
  explicacion: string;
  metricas: {
    distanciaPlanKm: number;
    distanciaRealKm: number;
    duracionPlanMin: number;
    duracionRealMin: number;
    distribZonas?: Record<string, number>; // % del tiempo en cada zona
    intensidadOk: boolean;
  };
}

/** Distribución del tiempo en zonas de FC, desde el stream de HR. */
function distribucionZonas(hr: number[], zonas: Record<string, [number, number]>): Record<string, number> {
  const conteo: Record<string, number> = { Z1: 0, Z2: 0, Z3: 0, Z4: 0, Z5: 0 };
  hr.forEach((h) => {
    for (const [z, [lo, hi]] of Object.entries(zonas)) {
      if (h >= lo && h < hi) { conteo[z]++; break; }
    }
  });
  const total = hr.length || 1;
  const pct: Record<string, number> = {};
  for (const z of Object.keys(conteo)) pct[z] = Math.round((conteo[z] / total) * 100);
  return pct;
}

/** ¿La familia del entreno es de baja intensidad (fácil/largo) o de calidad? */
function esBajaIntensidad(fam: string): boolean {
  return fam === "facil" || fam === "largo";
}

/**
 * Compara un entreno planeado con la actividad ejecutada.
 * zonasFC: zonas de FC del atleta (de su FCmáx), para leer la distribución.
 */
export function compararEntreno(
  plan: EntrenoDia,
  ejec: ActividadEjecutada | null,
  zonasFC: Record<string, [number, number]>
): ResultadoComparacion {
  const distPlanKm = estimarDistanciaPlan(plan);
  const base = {
    distanciaPlanKm: distPlanKm,
    distanciaRealKm: ejec ? Math.round((ejec.distanciaM / 1000) * 10) / 10 : 0,
    duracionPlanMin: plan.duracionMin,
    duracionRealMin: ejec ? Math.round(ejec.movingTimeS / 60) : 0,
    intensidadOk: false,
  };

  // No se ejecutó nada ese día
  if (!ejec) {
    return {
      grado: "no_ejecutado",
      titulo: plan.titulo.replace("Threshold - ", ""),
      explicacion: "No encontramos una carrera ese día. Si lo hiciste en otro momento o en otro dispositivo, no se registró en Strava.",
      metricas: base,
    };
  }

  const distReal = ejec.distanciaM / 1000;
  const durReal = ejec.movingTimeS / 60;
  const distDiffPct = distPlanKm > 0 ? ((distReal - distPlanKm) / distPlanKm) * 100 : 0;

  // Análisis de intensidad (lo más valioso)
  let distrib: Record<string, number> | undefined;
  let intensidadOk = true;
  let notaIntensidad = "";

  if (ejec.hrStream && ejec.hrStream.length > 3) {
    distrib = distribucionZonas(ejec.hrStream, zonasFC);
    const tiempoSuave = (distrib.Z1 ?? 0) + (distrib.Z2 ?? 0);
    const tiempoDuro = (distrib.Z3 ?? 0) + (distrib.Z4 ?? 0) + (distrib.Z5 ?? 0);

    if (esBajaIntensidad(plan.familia)) {
      // Un día fácil/largo debería ser mayormente Z1-Z2
      if (tiempoSuave >= 60) { intensidadOk = true; notaIntensidad = "Mantuviste la intensidad suave que pedía el día. Bien ejecutado."; }
      else { intensidadOk = false; notaIntensidad = `Planeaste un día suave, pero pasaste ${tiempoDuro}% del tiempo en Z3+. Correr fácil demasiado rápido suma fatiga y compromete tus días de calidad.`; }
    } else {
      // Un día de calidad debería tener buena porción en Z3-Z5
      if (tiempoDuro >= 40) { intensidadOk = true; notaIntensidad = "Alcanzaste la intensidad que buscaba el entreno. Buen trabajo de calidad."; }
      else { intensidadOk = false; notaIntensidad = `El entreno pedía intensidad alta, pero pasaste solo ${tiempoDuro}% en Z3+. Puede que faltara empuje o que el cuerpo no respondiera hoy.`; }
    }
  }
  base.intensidadOk = intensidadOk;
  if (distrib) (base as any).distribZonas = distrib;

  // Determinar el grado combinando distancia + intensidad
  const distOk = Math.abs(distDiffPct) <= 20;
  let grado: GradoComparacion;
  let explicacion: string;

  if (distOk && intensidadOk) {
    grado = "completo";
    explicacion = `Cumpliste el entreno. ${notaIntensidad}`;
  } else if (!intensidadOk) {
    grado = "diferente";
    explicacion = notaIntensidad;
  } else {
    grado = "parcial";
    const mas = distDiffPct > 0 ? "más" : "menos";
    explicacion = `Hiciste la intensidad correcta, pero la distancia fue ${Math.abs(Math.round(distDiffPct))}% ${mas} de lo planeado. ${notaIntensidad}`;
  }

  return { grado, titulo: plan.titulo.replace("Threshold - ", ""), explicacion, metricas: base };
}

/** Estima la distancia objetivo del plan desde su duración y familia. */
function estimarDistanciaPlan(plan: EntrenoDia): number {
  // Aproximación: ritmo medio según familia (min/km) sobre la duración
  const ritmoMin: Record<string, number> = { facil: 7.4, largo: 7.4, tempo: 6.8, intervalos: 6.2, cuestas: 7.0 };
  const r = ritmoMin[plan.familia] ?? 7.0;
  return Math.round((plan.duracionMin / r) * 10) / 10;
}