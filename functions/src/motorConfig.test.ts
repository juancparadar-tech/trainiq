import { describe, it, expect } from "vitest";
import { factorTaper, TAPER } from "./motorConfig";

describe("factorTaper — descenso gradual del taper (antes: escalón plano en escribirPlanV3)", () => {
  it("fuera del taper, factor pleno (1.00)", () => {
    expect(factorTaper(TAPER.dias + 1)).toBe(1);
    expect(factorTaper(999)).toBe(1);
  });

  it("decrece monótonamente conforme se acerca la carrera", () => {
    const dias = [TAPER.dias, 15, 10, 5, 1];
    const factores = dias.map(factorTaper);
    for (let i = 1; i < factores.length; i++) {
      expect(factores[i]).toBeLessThanOrEqual(factores[i - 1]);
    }
  });

  it("al entrar al taper (diasRestantes = TAPER.dias), factor alto (cerca de 100%)", () => {
    expect(factorTaper(TAPER.dias)).toBeGreaterThanOrEqual(0.95);
  });

  it("el día antes de la carrera, factor bajo (cerca del piso de la curva)", () => {
    expect(factorTaper(1)).toBeLessThanOrEqual(0.55);
  });

  it("nunca ensancha por encima de 1.00 ni cae de lo que define la curva", () => {
    for (let d = 1; d <= TAPER.dias + 5; d++) {
      const f = factorTaper(d);
      expect(f).toBeLessThanOrEqual(1);
      expect(f).toBeGreaterThanOrEqual(0.4);
    }
  });
});
