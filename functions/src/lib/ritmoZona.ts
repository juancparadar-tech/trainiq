/**
 * Threshold — Ritmo por zona, ÚNICA fuente de verdad
 * ============================================================================
 * Antes de este archivo (ago 2026), este mismo multiplicador vivía copiado
 * a mano en CUATRO sitios: motorV3.ts, index.ts (agendarSesionExtra),
 * planner/index.ts (dos veces: zonasRitmoDesdeUmbral y PACE_F), más
 * ZONAS_RITMO en public/index.html (el front no puede importar TypeScript
 * del backend, así que esa copia se mantiene a mano y debe seguir
 * sincronizada por convención, no por import).
 *
 * Julio 2026: se corrigió Z3 de 1.08 a 1.03 en zonasRitmoDesdeUmbral,
 * reportado por dos atletas ("los ritmos prescritos son lentos"), para
 * cumplir el criterio del coach: trabajo de umbral (MLSS) en IR 0.98-1.02
 * de la velocidad umbral. Ese fix NUNCA llegó a las otras tres copias
 * backend -- motorV3.ts (el motor que de verdad corre hoy) se quedó en
 * Z3=1.05, agendarSesionExtra en Z3=1.05, y PACE_F en planner/index.ts
 * ni siquiera se había tocado (seguía en el 1.08 original). Un atleta veía
 * "zona 3" en una sesión y un ritmo que, según la tabla que la misma app le
 * mostraba, era zona 2.
 *
 * Ahora solo existe AQUÍ. Si hay que volver a ajustar una zona, se ajusta
 * una vez y los tres consumidores backend lo heredan solos. El front
 * (public/index.html::ZONAS_RITMO) sigue siendo una copia manual -- si se
 * toca este archivo, hay que tocar esa tabla también.
 */
export const RITMO_ZONA: Record<1 | 2 | 3 | 4 | 5, number> = {
  1: 1.27, 2: 1.18, 3: 1.03, 4: 1.00, 5: 0.94,
};

/** Ritmo de recuperación entre repeticiones: más lento que hasta Z1. */
export const RITMO_RECUPERACION = 1.38;

/** Ritmo en seg/km para una zona, dado el umbral del atleta en seg/km. */
export function paceDeZona(umbralSegPorKm: number, zona: 1 | 2 | 3 | 4 | 5): number {
  return Math.round(umbralSegPorKm * RITMO_ZONA[zona]);
}

/** Formatea segundos/km a "m:ss". */
export function fmtPace(segPorKm: number): string {
  const m = Math.floor(segPorKm / 60);
  const s = Math.round(segPorKm % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}
