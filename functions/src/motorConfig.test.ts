import { describe, it, expect } from "vitest";
import { factorTaper, factorEnVentana, TAPER } from "./motorConfig";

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

  it("factorTaper es factorEnVentana con la ventana de TAPER.dias", () => {
    for (const d of [TAPER.dias, 15, 10, 5, 1]) {
      expect(factorTaper(d)).toBe(factorEnVentana(d, TAPER.dias));
    }
  });
});

describe("factorEnVentana — misma curva, estirada sobre cualquier ventana (BUG: meseta entre pico y taper)", () => {
  it("fuera de la ventana, factor pleno", () => {
    expect(factorEnVentana(36, 35)).toBe(1);
  });

  it("no se queda clavada en el mismo valor todo el tramo -- sin meseta larga", () => {
    // El bug que esto corrige: un "piso" fijo entre el pico y el taper
    // producía MUCHOS días consecutivos con el MISMO factor (una meseta
    // completa, no solo algún empate puntual por redondeo). Con una ventana
    // ancha (35 días, como pico-hasta-carrera), la curva debe recorrer
    // varios valores distintos, no sostener uno solo.
    const ventana = 35;
    const factores = Array.from({ length: ventana }, (_, i) => factorEnVentana(ventana - i, ventana));
    const valoresDistintos = new Set(factores).size;
    expect(valoresDistintos).toBeGreaterThan(5);
    // Y monotónico: nunca sube al acercarse la carrera.
    for (let i = 1; i < factores.length; i++) {
      expect(factores[i]).toBeLessThanOrEqual(factores[i - 1]);
    }
  });

  it("una ventana más ancha diluye la caída: muy cerca del final de una ventana angosta ya bajó más que a mitad de una ancha", () => {
    // A 1 día de una ventana de 12 (casi el piso de la curva) vs. a mitad de
    // una ventana de 35 (apenas arrancando el descenso real).
    const angostaCasiFinal = factorEnVentana(1, 12);
    const anchaAMitad = factorEnVentana(17, 35);
    expect(anchaAMitad).toBeGreaterThan(angostaCasiFinal);
  });
});
