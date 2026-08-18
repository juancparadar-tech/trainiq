/**
 * Threshold — Motor Determinista Fisiológico (V1)
 * PRINCIPIO #1: calcula fisiología con CIENCIA, no con IA. Fórmula tipada y verificable.
 */
export interface PMCPoint { day: string; load: number; ctl: number; atl: number; tsb: number; }
export type FormCategory = "muy_fresco" | "fresco" | "neutro" | "cargado" | "muy_cargado";
export interface FormInterpretation { tsb: number; categoria: FormCategory; nota: string; }

/**
 * Carga por sesión — TRIMP de Banister-HRR como medida PRIMARIA.
 * Prioridad (validada con el coach): TRIMP(FC) > relative_effort > duración.
 *
 * El relative_effort (suffer_score) de Strava NO es carga fisiológica: sobreestima
 * los rodajes largos (un long run Z2 de 2h dio 272, disparando el ATL). Por eso el
 * TRIMP calculado desde la FC va primero; relative_effort queda solo como fallback
 * cuando no hay FC disponible.
 *
 * Fórmula (Banister, ecuación masculina): TRIMP = min · HRr · 0.64 · e^(1.92·HRr)
 * con HRr = (HR − HRrest)/(HRmax − HRrest)  [FC de reserva].
 * NO se corrige por altitud: la FC ya incorpora la adaptación del atleta a Bogotá;
 * lo que cambia con la altitud es la relación ritmo↔FC, no la FC.
 *
 * NOTA: hrRest=50 es PROVISIONAL. Se reemplazará por la media móvil de 7-14 mañanas
 * leída desde Intervals.icu. El valor del denominador (HRmax − HRrest) domina el
 * resultado, así que el TSB no es plenamente confiable hasta conectar el HRrest real.
 */
export function sessionLoad(
  relativeEffort: number | null, movingTimeS: number,
  avgHr: number | null = null, hrRest = 50, hrMax = 169, sex: "M" | "F" = "M",
): number {
  const minutes = movingTimeS / 60;

  // 1) TRIMP-FC (Banister-HRR) — medida primaria de carga interna
  if (avgHr !== null && hrMax > hrRest) {
    let hrr = (avgHr - hrRest) / (hrMax - hrRest);
    hrr = Math.max(0, Math.min(1, hrr));
    const k = sex === "M" ? 1.92 : 1.67;
    return round1(minutes * hrr * 0.64 * Math.exp(k * hrr));
  }

  // 2) relative_effort (suffer_score) — SOLO fallback si no hay FC
  if (relativeEffort !== null && relativeEffort > 0) return relativeEffort;

  // 3) duración — último recurso
  return round1(minutes * 0.4);
}

/** Performance Management Chart (impulso-respuesta de Banister). */
export function computePMC(
  dailyLoad: Map<string, number>, start: Date, end: Date,
  ctlTau = 42, atlTau = 7, ctl0 = 0, atl0 = 0,
): PMCPoint[] {
  const aCtl = 1 - Math.exp(-1 / ctlTau);
  const aAtl = 1 - Math.exp(-1 / atlTau);
  let ctl = ctl0, atl = atl0;
  const out: PMCPoint[] = [];
  for (const d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const key = isoDay(d);
    const load = dailyLoad.get(key) ?? 0;
    const tsb = ctl - atl;
    ctl = ctl + (load - ctl) * aCtl;
    atl = atl + (load - atl) * aAtl;
    out.push({ day: key, load, ctl: round1(ctl), atl: round1(atl), tsb: round1(tsb) });
  }
  return out;
}

export function hrZones(hrMax: number): Record<string, [number, number]> {
  const z = (lo: number, hi: number): [number, number] => [Math.round(hrMax * lo), Math.round(hrMax * hi)];
  return { Z1: z(0.5, 0.6), Z2: z(0.6, 0.7), Z3: z(0.7, 0.8), Z4: z(0.8, 0.9), Z5: z(0.9, 1.0) };
}

export function interpretTSB(tsb: number): FormInterpretation {
  let categoria: FormCategory, nota: string;
  if (tsb > 25) { categoria = "muy_fresco"; nota = "riesgo de perder forma / transición"; }
  else if (tsb > 5) { categoria = "fresco"; nota = "listo para rendir / competir"; }
  else if (tsb > -10) { categoria = "neutro"; nota = "carga equilibrada"; }
  else if (tsb > -30) { categoria = "cargado"; nota = "construyendo fitness / vigilar recuperación"; }
  else { categoria = "muy_cargado"; nota = "fatiga alta / riesgo de sobreentreno"; }
  return { tsb, categoria, nota };
}

export interface SegmentCompare {
  fase: string; targetPaceSKm: number | null; actualPaceSKm: number | null;
  targetHr: number | null; actualHr: number | null;
}

export function compliance(segments: SegmentCompare[]): number {
  let ok = 0, total = 0;
  for (const s of segments) {
    if (s.targetPaceSKm && s.actualPaceSKm) {
      total++;
      if (Math.abs(s.actualPaceSKm - s.targetPaceSKm) <= s.targetPaceSKm * 0.05) ok++;
    }
  }
  return total ? Math.round((100 * ok) / total) : 0;
}

export function isoDay(d: Date): string { return d.toISOString().slice(0, 10); }
function round1(n: number): number { return Math.round(n * 10) / 10; }
