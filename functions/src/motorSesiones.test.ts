import { describe, it, expect } from "vitest";
import { buscarEjecucion, ActividadStrava } from "./motorSesiones";
import { Sesion } from "./sesiones";

function sesionBase(fecha: string, familia: string, duracionMin: number): Sesion {
  return {
    fecha, dia: "MO", semanaIdx: 0, cicloIdx: 0,
    esDescarga: false, esInicioMesociclo: false, estado: "pendiente",
    prescripcion: {
      familia, titulo: "-", duracionMin, zona: "-",
      estructura: { calentamiento: null, ejecucion: null, enfriamiento: null },
      bloques: null, tssEstimado: 0, etpUsadoSegKm: null, readinessUsado: null,
      evidenceConfidence: null, guiaRitmo: null,
    },
    ejecucion: null, analisis: null, generadaEn: Date.now(), regeneradaEn: null,
  } as unknown as Sesion;
}

function actividad(id: string, fecha: string, movingTimeS: number): ActividadStrava {
  return {
    id, fecha, nombre: "-", distanciaM: 0, movingTimeS, fcMedia: null, fcMax: null,
    elevacionM: null, relativeEffort: null, sport: "Run",
  };
}

describe("buscarEjecucion — la gracia de un día es solo hacia adelante", () => {
  it("una actividad del día ANTES no reclama la sesión, aunque su duración sea plausible", () => {
    // Caso real: tirada larga movida al lunes (78 min); el domingo el atleta
    // corrió 42 min sin relación con el plan. No debe emparejar.
    const sesion = sesionBase("2026-08-17", "largo", 78);
    const acts = [actividad("a1", "2026-08-16", 42 * 60)];
    expect(buscarEjecucion(sesion, acts, new Set())).toBeNull();
  });

  it("una actividad del día DESPUÉS sigue teniendo gracia (llegaste tarde, pero lo hiciste)", () => {
    const sesion = sesionBase("2026-08-17", "tempo", 40);
    const acts = [actividad("a1", "2026-08-18", 40 * 60)];
    expect(buscarEjecucion(sesion, acts, new Set())?.id).toBe("a1");
  });

  it("el mismo día siempre empareja, sin importar la duración", () => {
    const sesion = sesionBase("2026-08-17", "largo", 78);
    const acts = [actividad("a1", "2026-08-17", 10 * 60)];
    expect(buscarEjecucion(sesion, acts, new Set())?.id).toBe("a1");
  });

  it("si la única candidata es de un día antes, la sesión queda sin ejecución (no null por falta de datos)", () => {
    const sesion = sesionBase("2026-08-17", "facil", 30);
    const acts = [actividad("a1", "2026-08-16", 30 * 60), actividad("a2", "2026-08-19", 30 * 60)];
    // a2 está a 2 días (fuera de tolerancia); a1 está antes: ninguna aplica.
    expect(buscarEjecucion(sesion, acts, new Set())).toBeNull();
  });
});
