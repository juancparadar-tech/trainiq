import { describe, it, expect } from "vitest";
import {
  proyectarRiegel, mejorEsfuerzoEstandar, mejorEsfuerzoADistancia, estimarTiempoObjetivo, EsfuerzoResumen,
} from "./tiempoObjetivo";

describe("proyectarRiegel", () => {
  it("proyectar a la misma distancia no cambia el tiempo", () => {
    expect(proyectarRiegel(2400, 10000, 10000)).toBeCloseTo(2400, 5);
  });
  it("proyectar a una distancia mayor da un tiempo mayor (no lineal)", () => {
    const t21k = proyectarRiegel(2400, 10000, 21097); // 40:00 en 10K -> 21K
    // Lineal daria 2400*2.1097=5063s (84:23). Riegel debe dar MAS que eso
    // por la fatiga no lineal, pero no un salto absurdo.
    expect(t21k).toBeGreaterThan(2400 * 2.1097);
    expect(t21k).toBeLessThan(2400 * 2.3);
  });
});

describe("mejorEsfuerzoEstandar", () => {
  const hoy = new Date("2026-08-17T12:00:00Z").getTime();

  it("entre dos 10K, gana el mas rapido, no el mas reciente", () => {
    const acts: EsfuerzoResumen[] = [
      { fecha: "2026-07-01", distanciaM: 10050, movingTimeS: 2500 }, // mas lento
      { fecha: "2026-07-20", distanciaM: 9980, movingTimeS: 2300 },  // mas rapido
    ];
    const m = mejorEsfuerzoADistancia(acts, "10K", hoy);
    expect(m).not.toBeNull();
    expect(m!.tiempoS).toBe(2300);
  });

  it("prefiere 10K sobre 5K aunque el 5K sea mas reciente (no compara paces entre distancias)", () => {
    const acts: EsfuerzoResumen[] = [
      { fecha: "2026-07-20", distanciaM: 9980, movingTimeS: 2300 },  // 10K
      { fecha: "2026-08-10", distanciaM: 5000, movingTimeS: 1100 },  // 5K, pace mas rapido pero otra distancia
    ];
    const m = mejorEsfuerzoEstandar(acts, hoy);
    expect(m).not.toBeNull();
    expect(m!.distanciaNombre).toBe("10K");
    expect(m!.tiempoS).toBe(2300);
  });

  it("sin 10K disponible, cae al siguiente en el orden de preferencia", () => {
    const acts: EsfuerzoResumen[] = [
      { fecha: "2026-08-10", distanciaM: 5000, movingTimeS: 1100 },
    ];
    const m = mejorEsfuerzoEstandar(acts, hoy);
    expect(m!.distanciaNombre).toBe("5K");
  });

  it("ignora actividades fuera de la ventana de busqueda", () => {
    const acts: EsfuerzoResumen[] = [
      { fecha: "2025-01-01", distanciaM: 10000, movingTimeS: 2000 }, // muy vieja
    ];
    expect(mejorEsfuerzoEstandar(acts, hoy, 120)).toBeNull();
  });

  it("ignora distancias que no son estandar", () => {
    const acts: EsfuerzoResumen[] = [
      { fecha: "2026-08-01", distanciaM: 7300, movingTimeS: 1800 }, // no matchea ninguna estandar
    ];
    expect(mejorEsfuerzoEstandar(acts, hoy)).toBeNull();
  });

  it("ignora fechas futuras (defensivo)", () => {
    const acts: EsfuerzoResumen[] = [
      { fecha: "2026-09-01", distanciaM: 10000, movingTimeS: 2000 },
    ];
    expect(mejorEsfuerzoEstandar(acts, hoy)).toBeNull();
  });
});

describe("estimarTiempoObjetivo — prioridad umbral > riegel > null", () => {
  it("con umbral medido, usa umbral aunque haya actividades", () => {
    const r = estimarTiempoObjetivo({
      distanciaObjetivoM: 21097, umbralSegPorKm: 300,
      actividades: [{ fecha: "2026-08-01", distanciaM: 10000, movingTimeS: 2000 }],
    });
    expect(r!.fuente).toBe("umbral");
  });

  it("sin umbral, usa el mejor esfuerzo estandar via Riegel", () => {
    const r = estimarTiempoObjetivo({
      distanciaObjetivoM: 21097, umbralSegPorKm: null,
      actividades: [{ fecha: "2026-08-01", distanciaM: 10000, movingTimeS: 2400 }],
      hoyMs: new Date("2026-08-17T12:00:00Z").getTime(),
    });
    expect(r!.fuente).toBe("riegel");
    expect(r!.tiempoMin).toBeGreaterThan(40); // mas que el doble lineal de 40 min
  });

  it("sin umbral y sin actividades utilizables, no inventa nada", () => {
    const r = estimarTiempoObjetivo({ distanciaObjetivoM: 21097, umbralSegPorKm: null });
    expect(r).toBeNull();
  });
});
