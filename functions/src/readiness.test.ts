import { describe, it, expect } from "vitest";
import { fatigueState, capacityModifier, calcularReadiness, BASE_POR_ESTADO } from "./readiness";

// Estos tests fijan el comportamiento del REGRESION que motivó el rediseño de
// readiness.ts (ver el docblock del archivo): un atleta con CTL 90 / ATL 90 /
// TSB 0 daba Readiness 9.5 con la fórmula descartada, y un atleta MÁS
// entrenado salía PEOR que uno menos entrenado con el mismo TSB. Si alguien
// reintroduce esa colinealidad sin querer, este test debe fallar.
describe("calcularReadiness — no repetir el bug de colinealidad TSB/CTL/ATL", () => {
  it("con TSB=0 (equilibrado), un CTL alto NO castiga el readiness", () => {
    const atletaEntrenado = calcularReadiness(0, 90);
    const atletaPocoEntrenado = calcularReadiness(0, 20);
    expect(atletaEntrenado.readiness).toBe(atletaPocoEntrenado.readiness);
    expect(atletaEntrenado.readiness).toBeGreaterThan(50); // no debe caer a "recuperación"
  });

  it("el readiness depende SOLO del estado de fatiga (TSB), nunca del CTL", () => {
    const bajo = calcularReadiness(5, 20);
    const alto = calcularReadiness(5, 120);
    expect(bajo.readiness).toBe(alto.readiness);
    expect(bajo.fatigueState).toBe(alto.fatigueState);
  });

  it("capacityModifier() varía con el CTL pero ya no forma parte de ReadinessResult", () => {
    // capacityModifier quedó huérfano (se calculaba, se exponía en
    // plan/current, pero ningún módulo de prescripción lo consumía). Se
    // retiró de ReadinessResult en la auditoría de ago 2026; la función pura
    // se conserva por si se retoma con un consumidor explícito.
    expect(capacityModifier(20)).not.toBe(capacityModifier(120));
    const bajo = calcularReadiness(0, 20);
    const alto = calcularReadiness(0, 120);
    expect((bajo as any).capacityModifier).toBeUndefined();
    expect(bajo.readiness).toBe(alto.readiness);
  });
});

describe("fatigueState — bandas de Banister", () => {
  it.each([
    [-25, "fatiga_alta"],
    [-15, "fatiga_moderada"],
    [0, "equilibrado"],
    [15, "fresco"],
    [30, "muy_fresco"],
  ] as const)("TSB=%d -> %s", (tsb, esperado) => {
    expect(fatigueState(tsb)).toBe(esperado);
  });
});

describe("readiness base por estado", () => {
  it("equilibrado ancla en 75 (el único valor dado explícitamente por el fisiólogo)", () => {
    expect(BASE_POR_ESTADO.equilibrado).toBe(75);
  });

  it("muy_fresco NO es el estado con mayor readiness (riesgo de desentrenamiento)", () => {
    expect(BASE_POR_ESTADO.muy_fresco).toBeLessThan(BASE_POR_ESTADO.fresco);
  });

  it("la fatiga alta siempre produce el readiness más bajo", () => {
    const valores = Object.values(BASE_POR_ESTADO);
    expect(BASE_POR_ESTADO.fatiga_alta).toBe(Math.min(...valores));
  });
});

describe("capacityModifier", () => {
  it("crece monótonamente con el CTL", () => {
    const ctls = [10, 40, 70, 100];
    const mods = ctls.map(capacityModifier);
    for (let i = 1; i < mods.length; i++) expect(mods[i]).toBeGreaterThanOrEqual(mods[i - 1]);
  });
});

describe("calcularReadiness — advertencias de bienestar", () => {
  it("nunca empuja a entrenar con fatiga alta: siempre trae advertencia", () => {
    const r = calcularReadiness(-25, 50);
    expect(r.advertencia).not.toBeNull();
  });

  it("no hay advertencia en estado equilibrado", () => {
    const r = calcularReadiness(0, 50);
    expect(r.advertencia).toBeNull();
  });
});
