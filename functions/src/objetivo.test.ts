import { describe, it, expect } from "vitest";
import { validarCarreraPrep, Objetivo, CarreraPrep, CARRERA_PREP_DIST_MAX_KM } from "./objetivo";

const HOY = new Date("2026-08-01T12:00:00Z");

function objetivoCarrera(fechaCarrera: string): Objetivo {
  return { tipo: "carrera", fechaCarrera, distanciaPreset: "21k" };
}

function prep(overrides: Partial<CarreraPrep> = {}): CarreraPrep {
  return { fecha: "2026-09-15", distanciaKm: 10, enfoque: "controlada", ...overrides };
}

describe("validarCarreraPrep — carrera de preparación (opcional, estilo Runna)", () => {
  it("acepta una carrera de preparación válida", () => {
    expect(validarCarreraPrep(objetivoCarrera("2026-10-15"), prep(), HOY)).toBeNull();
  });

  it("rechaza distancia por encima del tope: competiría con la meta por recuperación", () => {
    const err = validarCarreraPrep(
      objetivoCarrera("2026-10-15"), prep({ distanciaKm: CARRERA_PREP_DIST_MAX_KM + 1 }), HOY);
    expect(err).toMatch(/no debería superar/);
  });

  it("acepta exactamente el tope de distancia", () => {
    const err = validarCarreraPrep(
      objetivoCarrera("2026-10-15"), prep({ distanciaKm: CARRERA_PREP_DIST_MAX_KM }), HOY);
    expect(err).toBeNull();
  });

  it("rechaza una fecha ya pasada", () => {
    const err = validarCarreraPrep(objetivoCarrera("2026-10-15"), prep({ fecha: "2026-07-01" }), HOY);
    expect(err).toMatch(/ya pasó/);
  });

  it("rechaza una fecha igual o posterior a la carrera meta", () => {
    const err = validarCarreraPrep(objetivoCarrera("2026-09-15"), prep({ fecha: "2026-09-15" }), HOY);
    expect(err).toMatch(/antes de tu carrera meta/);
  });

  it("rechaza si está demasiado cerca de la meta: choca con el taper", () => {
    // Carrera meta el 20 sept; prep el 10 sept -> 10 días de separación, < 14.
    const err = validarCarreraPrep(
      objetivoCarrera("2026-09-20"), prep({ fecha: "2026-09-10" }), HOY);
    expect(err).toMatch(/taper/);
  });

  it("acepta justo en el mínimo de separación permitido", () => {
    // 14 días exactos de separación.
    const err = validarCarreraPrep(
      objetivoCarrera("2026-09-24"), prep({ fecha: "2026-09-10" }), HOY);
    expect(err).toBeNull();
  });

  it("rechaza un enfoque inválido", () => {
    const err = validarCarreraPrep(
      objetivoCarrera("2026-10-15"), prep({ enfoque: "a-tope" as any }), HOY);
    expect(err).toMatch(/enfoque/);
  });

  it("sin objetivo de carrera (tipo forma), no exige relación con una meta", () => {
    const objForma: Objetivo = { tipo: "forma", metaForma: "base_aerobica" };
    expect(validarCarreraPrep(objForma, prep(), HOY)).toBeNull();
  });
});
