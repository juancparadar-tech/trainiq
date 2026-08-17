import { describe, it, expect } from "vitest";
import {
  duracionScore, recenciaScore, penalizacionDeriva, calidadScore,
  calcularCapacidadDemostrada, FRACCION_MINIMA_VOLUMEN,
} from "./capacidad";
import { Sesion } from "./sesiones";

describe("duracionScore — no lineal: 2h no vale 4x una de 60min", () => {
  it("60 min = 1.00 (ancla)", () => {
    expect(duracionScore(60)).toBeCloseTo(1.0, 5);
  });
  it("120 min NO vale 2.0 (sería lineal); vale sqrt(2) ~= 1.41", () => {
    expect(duracionScore(120)).toBeCloseTo(Math.sqrt(2), 5);
    expect(duracionScore(120)).toBeLessThan(2.0);
  });
});

describe("recenciaScore — decaimiento continuo, sin discontinuidades de ventana", () => {
  it("edad 0 -> score 1.0", () => {
    expect(recenciaScore(0)).toBeCloseTo(1.0, 5);
  });
  it("decrece monótonamente con la edad", () => {
    const edades = [0, 14, 28, 60, 120];
    const scores = edades.map(recenciaScore);
    for (let i = 1; i < scores.length; i++) expect(scores[i]).toBeLessThan(scores[i - 1]);
  });
});

describe("penalizacionDeriva — no desaparece con deriva alta, deja de gobernar", () => {
  it("deriva 12% conserva ~10% de su valor, no cae a 0", () => {
    const p = penalizacionDeriva(0.12);
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(0.15);
  });
  it("sin FC (no se puede verificar), penalización conservadora fija", () => {
    expect(penalizacionDeriva(null)).toBe(0.70);
  });
});

describe("calcularCapacidadDemostrada — el mayor DCS marca la referencia de volumen", () => {
  it("una tirada larga reciente y limpia gobierna sobre una corta", () => {
    const sesiones: Sesion[] = [
      {
        estado: "ejecutada",
        prescripcion: { readinessUsado: 75 } as any,
        ejecucion: { movingTimeS: 17 * 60, distanciaM: 3000, fechaReal: "2026-08-10" } as any,
        analisis: { executionQuality: 90, evidenceScore: 85, derivaCardiaca: 0.03 } as any,
      } as unknown as Sesion,
      {
        estado: "ejecutada",
        prescripcion: { readinessUsado: 75 } as any,
        ejecucion: { movingTimeS: 102 * 60, distanciaM: 17000, fechaReal: "2026-08-15" } as any,
        analisis: { executionQuality: 88, evidenceScore: 82, derivaCardiaca: 0.04 } as any,
      } as unknown as Sesion,
    ];
    const cap = calcularCapacidadDemostrada(sesiones, "2026-08-17");
    expect(cap.referencia?.duracionMin).toBe(102);
    expect(cap.volumenMinimoMin).toBe(Math.round(102 * FRACCION_MINIMA_VOLUMEN));
  });

  it("deriva alta degrada la referencia aunque el volumen sea mayor", () => {
    const sesiones: Sesion[] = [
      {
        estado: "ejecutada",
        prescripcion: { readinessUsado: 75 } as any,
        ejecucion: { movingTimeS: 40 * 60, distanciaM: 7000, fechaReal: "2026-08-14" } as any,
        analisis: { executionQuality: 90, evidenceScore: 88, derivaCardiaca: 0.02 } as any,
      } as unknown as Sesion,
      {
        // Volumen mayor, pero deriva del 14%: sufrimiento, no capacidad sostenible.
        estado: "ejecutada",
        prescripcion: { readinessUsado: 75 } as any,
        ejecucion: { movingTimeS: 90 * 60, distanciaM: 14000, fechaReal: "2026-08-15" } as any,
        analisis: { executionQuality: 70, evidenceScore: 60, derivaCardiaca: 0.14 } as any,
      } as unknown as Sesion,
    ];
    const cap = calcularCapacidadDemostrada(sesiones, "2026-08-17");
    expect(cap.referencia?.duracionMin).toBe(40);
  });

  it("sin evidencia, no inventa una referencia", () => {
    const cap = calcularCapacidadDemostrada([], "2026-08-17");
    expect(cap.referencia).toBeNull();
    expect(cap.volumenMinimoMin).toBeNull();
  });

  it("sesiones de menos de 20 min no demuestran capacidad de volumen", () => {
    const sesiones: Sesion[] = [{
      estado: "ejecutada",
      prescripcion: { readinessUsado: 75 } as any,
      ejecucion: { movingTimeS: 15 * 60, distanciaM: 2500, fechaReal: "2026-08-15" } as any,
      analisis: { executionQuality: 95, evidenceScore: 90, derivaCardiaca: 0.01 } as any,
    } as unknown as Sesion];
    const cap = calcularCapacidadDemostrada(sesiones, "2026-08-17");
    expect(cap.referencia).toBeNull();
  });
});
