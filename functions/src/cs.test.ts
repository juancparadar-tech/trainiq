import { describe, it, expect } from "vitest";
import {
  ajustarCriticalSpeed, consolidarMejores, nivelFCDeEsfuerzos, MejorEsfuerzo,
  CS_MIN_MS, CS_MAX_MS, R2_MINIMO,
} from "./cs";

/** Construye un esfuerzo sintético exactamente sobre d = wPrime + cs*t (r²=1). */
function esfuerzoSintetico(
  duracionS: number, csMs: number, wPrimeM: number,
  opts: Partial<MejorEsfuerzo> = {},
): MejorEsfuerzo {
  const distanciaM = wPrimeM + csMs * duracionS;
  return {
    duracionS, distanciaM,
    velMediaMs: distanciaM / duracionS,
    paceSegKm: Math.round(1000 / (distanciaM / duracionS)),
    fcMedia: opts.fcMedia ?? null,
    cvRitmo: opts.cvRitmo ?? 0.02,
    velMaxMs: opts.velMaxMs ?? (distanciaM / duracionS) * 1.05,
    activityId: opts.activityId ?? `act-${duracionS}`,
    day: opts.day ?? "2026-07-01",
  };
}

function mapa(esfuerzos: MejorEsfuerzo[]): Map<number, MejorEsfuerzo> {
  const m = new Map<number, MejorEsfuerzo>();
  for (const e of esfuerzos) m.set(e.duracionS, e);
  return m;
}

describe("ajustarCriticalSpeed — validación del modelo, no umbrales arbitrarios de W'", () => {
  it("ajuste perfecto sobre 3+ duraciones con 3 actividades distintas: ok", () => {
    const cs = 3.5, wp = 200; // ~2:59/km, W' 200m — fisiológicamente plausible
    const esfuerzos = [
      esfuerzoSintetico(180, cs, wp, { activityId: "a1" }),
      esfuerzoSintetico(480, cs, wp, { activityId: "a2" }),
      esfuerzoSintetico(1200, cs, wp, { activityId: "a3" }),
    ];
    const res = ajustarCriticalSpeed(mapa(esfuerzos), 90, 190, Date.now());
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.fit.r2).toBeGreaterThanOrEqual(R2_MINIMO);
      expect(res.fit.csMs).toBeCloseTo(cs, 1);
      expect(res.fit.nActividades).toBe(3);
    }
  });

  it("con menos de 3 duraciones válidas, rechaza con motivo pocos_puntos", () => {
    const esfuerzos = [esfuerzoSintetico(180, 3.5, 200), esfuerzoSintetico(480, 3.5, 200)];
    const res = ajustarCriticalSpeed(mapa(esfuerzos), 90, null, Date.now());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.rechazo.motivo).toBe("pocos_puntos");
  });

  it("rechaza CS fuera del rango fisiológico plausible", () => {
    // CS de 10 m/s (2:34/km ó más rápido) está fuera de CS_MAX_MS.
    const csImplausible = CS_MAX_MS + 2;
    const esfuerzos = [
      esfuerzoSintetico(180, csImplausible, 50, { velMaxMs: csImplausible + 5 }),
      esfuerzoSintetico(480, csImplausible, 50, { velMaxMs: csImplausible + 5 }),
      esfuerzoSintetico(1200, csImplausible, 50, { velMaxMs: csImplausible + 5 }),
    ];
    const res = ajustarCriticalSpeed(mapa(esfuerzos), 90, null, Date.now());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.rechazo.motivo).toBe("cs_implausible");
  });

  it("rechaza cuando CS supera la velocidad máxima observada (no es fisiológico)", () => {
    const cs = 3.5, wp = 200;
    const esfuerzos = [
      esfuerzoSintetico(180, cs, wp, { velMaxMs: cs * 0.9 }), // velMax menor que la CS ajustada
      esfuerzoSintetico(480, cs, wp, { velMaxMs: cs * 0.9 }),
      esfuerzoSintetico(1200, cs, wp, { velMaxMs: cs * 0.9 }),
    ];
    const res = ajustarCriticalSpeed(mapa(esfuerzos), 90, null, Date.now());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.rechazo.motivo).toBe("cs_implausible");
  });

  it("filtra esfuerzos submáximos por FC cuando hay suficientes puntos duros", () => {
    const cs = 3.5, wp = 200;
    const fcMax = 190;
    // 3 esfuerzos "duros" (FC alta, cerca de fcMax) que definen la recta real...
    const duros = [
      esfuerzoSintetico(180, cs, wp, { activityId: "d1", fcMedia: 182 }),
      esfuerzoSintetico(480, cs, wp, { activityId: "d2", fcMedia: 180 }),
      esfuerzoSintetico(1200, cs, wp, { activityId: "d3", fcMedia: 178 }),
    ];
    // ...y uno "submáximo" (FC baja) que, si entrara en el ajuste, aplanaría la recta.
    const submaximo = esfuerzoSintetico(1800, cs * 0.7, wp, { activityId: "s1", fcMedia: 130 });
    const res = ajustarCriticalSpeed(mapa([...duros, submaximo]), 90, fcMax, Date.now());
    expect(res.ok).toBe(true);
    if (res.ok) {
      // El submáximo no debe haber entrado: la CS ajustada debe seguir cerca de la real.
      expect(res.fit.csMs).toBeCloseTo(cs, 1);
      expect(res.fit.nActividades).toBe(3);
    }
  });
});

describe("consolidarMejores — se queda con el más rápido por duración", () => {
  it("entre dos esfuerzos de la misma duración, gana el de mayor velocidad", () => {
    const lento = esfuerzoSintetico(300, 3.0, 100, { activityId: "lento" });
    const rapido = esfuerzoSintetico(300, 3.5, 100, { activityId: "rapido" });
    const consolidado = consolidarMejores([lento, rapido]);
    expect(consolidado.get(300)?.activityId).toBe("rapido");
  });
});

describe("nivelFCDeEsfuerzos — modula confianza, no el cálculo de CS", () => {
  it("sin FC máxima conocida, nivel desconocido", () => {
    const r = nivelFCDeEsfuerzos([esfuerzoSintetico(300, 3.5, 100, { fcMedia: 170 })], null);
    expect(r.nivel).toBe("desconocida");
  });
  it("FC media cerca del máximo -> nivel alta", () => {
    const r = nivelFCDeEsfuerzos([esfuerzoSintetico(1200, 3.5, 100, { fcMedia: 180 })], 190);
    expect(r.nivel).toBe("alta");
  });
});
