import { describe, it, expect } from "vitest";
import {
  recencia, qBase, factorFC, estabilidadAjuste, coberturaDuraciones,
  detectarGpsPobre, calcularEvidenceConfidence,
} from "./confianza";
import { MejorEsfuerzo, CriticalSpeedFit } from "./cs";

describe("recencia — más antigua, menos confianza", () => {
  it("decrece (o se mantiene) monótonamente con la edad efectiva", () => {
    const edades = [5, 20, 45, 75, 200];
    const valores = edades.map(recencia);
    for (let i = 1; i < valores.length; i++) expect(valores[i]).toBeLessThanOrEqual(valores[i - 1]);
  });
});

describe("qBase — GPS pobre es un umbral duro deliberado", () => {
  it("GPS pobre siempre da 0.50, sin importar CV ni pausas", () => {
    expect(qBase(0.01, 0, true)).toBe(0.50);
  });
  it("con GPS limpio, manda el peor entre CV y pausas", () => {
    // CV excelente pero muchas pausas: las pausas deben dominar.
    const q = qBase(0.02, 0.12, false);
    expect(q).toBeLessThan(0.70);
  });
});

describe("factorFC — sin FC conocida es conservador, no optimista", () => {
  it("sin FC media o sin FCmax, usa el valor conservador FFC_DESCONOCIDA (0.70)", () => {
    expect(factorFC(null, 190)).toBe(0.70);
    expect(factorFC(170, null)).toBe(0.70);
  });
  it("esfuerzo por debajo del 75% de FCmax tiene la penalización máxima", () => {
    expect(factorFC(130, 190)).toBe(0.60);
  });
});

describe("estabilidadAjuste — r2<=0.95 no debería llegar aquí (cs.ts ya lo rechaza)", () => {
  it("r2 muy alto y RMSE bajo -> estabilidad máxima", () => {
    expect(estabilidadAjuste(0.995, 1)).toBe(1.00);
  });
});

describe("coberturaDuraciones — sin ancla larga, la extrapolación es grande", () => {
  const eNormal = (durS: number): MejorEsfuerzo => ({
    duracionS: durS, distanciaM: durS * 3.5, velMediaMs: 3.5, paceSegKm: 286,
    fcMedia: null, cvRitmo: 0.02, velMaxMs: 4, activityId: "x", day: "2026-01-01",
  });
  it("solo esfuerzos cortos (<8min) -> cobertura pobre", () => {
    expect(coberturaDuraciones([eNormal(180), eNormal(300)])).toBeLessThan(0.5);
  });
  it("con un esfuerzo de 20+ min -> cobertura plena", () => {
    expect(coberturaDuraciones([eNormal(180), eNormal(1200)])).toBe(1.00);
  });
});

describe("detectarGpsPobre", () => {
  it("menos de 3 puntos se trata como pobre (no hay datos suficientes)", () => {
    expect(detectarGpsPobre([1, 2], [0, 1])).toBe(true);
  });
  it("velocidad estable y continua no se marca como pobre", () => {
    const n = 60;
    const velMs = Array.from({ length: n }, () => 3.5);
    const timeS = Array.from({ length: n }, (_, i) => i);
    expect(detectarGpsPobre(velMs, timeS)).toBe(false);
  });
  it("un salto de velocidad físicamente imposible se marca como pobre", () => {
    const velMs = [3, 3.1, 3.2, 20, 3.3, 3.2]; // salto de ~17 m/s en 1s
    const timeS = [0, 1, 2, 3, 4, 5];
    expect(detectarGpsPobre(velMs, timeS)).toBe(true);
  });
});

describe("calcularEvidenceConfidence — caso documentado: ajuste perfecto, evidencia pobre", () => {
  it("r²=1.00 con un solo esfuerzo submáximo y viejo da confianza BAJA, no alta", () => {
    const esfuerzo: MejorEsfuerzo = {
      duracionS: 1800, distanciaM: 1800 * 2.8, velMediaMs: 2.8, paceSegKm: 357,
      fcMedia: 140, cvRitmo: 0.02, velMaxMs: 3.0, activityId: "unico", day: "2026-01-01",
    };
    const fit: CriticalSpeedFit = {
      csMs: 2.8, csPaceSegKm: 357, wPrimeM: 50, r2: 1.00, nPuntos: 1, nActividades: 1,
      duracionesUsadas: [1800], esfuerzos: [esfuerzo], ventanaDias: 90,
      diasDesdeUltimo: 120, nivelFC: "baja", fcMediaPonderada: 140,
    };
    const conf = calcularEvidenceConfidence(fit, 190, 0, false, new Date("2026-05-01").getTime());
    // El ajuste es perfecto (r2=1) pero la evidencia es pobre: la confianza
    // final debe reflejar la evidencia, no el r².
    expect(conf.evidenceConfidence).toBeLessThan(0.40);
  });
});
