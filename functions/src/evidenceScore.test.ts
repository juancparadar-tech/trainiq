import { describe, it, expect } from "vitest";
import {
  interpolar, stabilityScore, durationScore, executionScore, qbaseCV, cvScore,
  calcularEvidenceScore, factorAjustePorEvidencia, Curva,
} from "./evidenceScore";

describe("interpolar — satura en los extremos, no extrapola", () => {
  const curva: Curva = [[0, 100], [10, 50], [20, 0]];
  it("por debajo del rango, satura al primer punto", () => {
    expect(interpolar(curva, -5)).toBe(100);
  });
  it("por encima del rango, satura al último punto", () => {
    expect(interpolar(curva, 999)).toBe(0);
  });
  it("interpola linealmente en el punto medio", () => {
    expect(interpolar(curva, 5)).toBe(75);
  });
});

describe("stabilityScore — deriva cardíaca continua, sin cortes duros", () => {
  it("deriva 4.9% y 5.1% no son opuestas (continuidad, no corte binario)", () => {
    const a = stabilityScore(0.049)!;
    const b = stabilityScore(0.051)!;
    expect(Math.abs(a - b)).toBeLessThan(5);
  });
  it("sin deriva medida, devuelve null (no inventa)", () => {
    expect(stabilityScore(null)).toBeNull();
  });
  it("deriva 0% es el score máximo", () => {
    expect(stabilityScore(0)).toBe(100);
  });
});

describe("calcularEvidenceScore — redistribución de pesos cuando falta un componente", () => {
  it("sin deriva ni CV, el score no colapsa a 0: se redistribuye sobre duración+ejecución", () => {
    const r = calcularEvidenceScore(1.0, null, 0, null);
    expect(r.evidenceScore).toBeGreaterThan(0);
    expect(r.stability).toBeNull();
  });

  it("cumplimiento perfecto + ejecución perfecta + deriva 0 -> evidencia alta", () => {
    const r = calcularEvidenceScore(1.0, 0, 0, 0.02);
    expect(r.evidenceScore).toBeGreaterThanOrEqual(95);
  });

  it("Execution Quality NO incluye estabilidad (mide ejecución, no evidencia)", () => {
    // Deriva pésima pero ejecución/duración perfectas: executionQuality debe
    // seguir siendo alto aunque el evidenceScore caiga por la estabilidad.
    const r = calcularEvidenceScore(1.0, 0.12, 0, null);
    expect(r.executionQuality).toBeGreaterThanOrEqual(95);
    expect(r.evidenceScore).toBeLessThan(r.executionQuality!);
  });
});

describe("factorAjustePorEvidencia — un tempo corto mueve el ETP menos que uno largo", () => {
  it("evidence score bajo produce un factor de ajuste proporcionalmente bajo", () => {
    expect(factorAjustePorEvidencia(45)).toBeCloseTo(0.45, 5);
    expect(factorAjustePorEvidencia(90)).toBeCloseTo(0.90, 5);
  });
  it("nunca sale del rango [0,1]", () => {
    expect(factorAjustePorEvidencia(-10)).toBe(0);
    expect(factorAjustePorEvidencia(150)).toBe(1);
  });
});

describe("qbaseCV vs cvScore — Qbase debe ser más tolerante que Execution/CV score", () => {
  it("con el mismo CV, qbaseCV nunca es más estricto que cvScore", () => {
    for (const cv of [0.02, 0.04, 0.06, 0.08, 0.10]) {
      const qb = qbaseCV(cv)! * 100;
      const cs = cvScore(cv)!;
      expect(qb).toBeGreaterThanOrEqual(cs);
    }
  });
});
