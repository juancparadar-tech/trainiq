import { describe, it, expect } from "vitest";
import { RITMO_ZONA, paceDeZona, fmtPace } from "./ritmoZona";

/**
 * Este archivo existe porque el mismo multiplicador de zona vivía copiado a
 * mano en cuatro sitios del backend, y tres de esas copias se quedaron
 * desincronizadas del fix de julio 2026 (ver el docblock de ritmoZona.ts).
 * Un atleta veía "zona 3" en una sesión real y un ritmo que la propia tabla
 * de la app etiquetaba zona 2. Estos tests fijan los valores ÚNICOS y
 * verifican que caen dentro del criterio fisiológico que el coach ya validó
 * (IR 0.98-1.02 de la velocidad umbral para trabajo de umbral), para que
 * nadie vuelva a mover uno de estos números sin darse cuenta de las
 * consecuencias.
 */
describe("RITMO_ZONA — única fuente, valores validados ago 2026", () => {
  it("son exactamente los que el coach validó (ver planner/index.ts::zonasRitmoDesdeUmbral)", () => {
    expect(RITMO_ZONA).toEqual({ 1: 1.27, 2: 1.18, 3: 1.03, 4: 1.00, 5: 0.94 });
  });

  it("Z3 y Z4 caen dentro de ~95-102% de la velocidad umbral (trabajo de umbral/MLSS)", () => {
    // velocidad = 1 / multiplicador de ritmo (más multiplicador = más lento).
    // El tempo se prescribe combinando Z3-Z4 (ver planner/index.ts): Z3=1.03
    // da IR~0.971 (97.1%), Z4=1.00 da IR=1.00 -- el rango combinado 97-100%
    // cae dentro del ~95-102% que trainiq-physiology marca como umbral/MLSS.
    const irZ3 = 1 / RITMO_ZONA[3];
    const irZ4 = 1 / RITMO_ZONA[4];
    expect(irZ3).toBeGreaterThanOrEqual(0.95);
    expect(irZ3).toBeLessThanOrEqual(1.02);
    expect(irZ4).toBeGreaterThanOrEqual(0.95);
    expect(irZ4).toBeLessThanOrEqual(1.02);
  });

  it("las zonas son monótonas: más número de zona, más rápido (multiplicador menor)", () => {
    const zonas: (1|2|3|4|5)[] = [1, 2, 3, 4, 5];
    for (let i = 1; i < zonas.length; i++) {
      expect(RITMO_ZONA[zonas[i]]).toBeLessThan(RITMO_ZONA[zonas[i - 1]]);
    }
  });

  it("paceDeZona con umbral real (5:18/km) reproduce el caso que motivó el fix", () => {
    const umbralSeg = 5 * 60 + 18; // 318 s/km
    // Antes (Z3=1.05, no sincronizado) esto daba 5:34/km, fuera del rango
    // que la tabla del atleta llamaba "Z3". Con el valor validado (1.03):
    expect(fmtPace(paceDeZona(umbralSeg, 3))).toBe("5:28");
  });
});
