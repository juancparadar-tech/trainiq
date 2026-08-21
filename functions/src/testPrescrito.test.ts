import { describe, it, expect } from "vitest";
import { decidirTest, ContextoDecision } from "./testPrescrito";

// Contexto base: confianza alta, sin sesgo, sin bloqueos de seguridad.
// Cada test parte de aquí y solo cambia lo que quiere probar.
function base(overrides: Partial<ContextoDecision> = {}): ContextoDecision {
  return {
    evidenceConfidence: 0.44,
    readiness: 80,
    ctl: 30,
    historial: { hayCarreraLarga: true, hayEsfuerzoSostenido: true, mesesDeHistorial: 12 },
    diasSinEvidenciaAlta: 50,
    diasDesdeUltimoTest: null,
    sesgoInfraestimacion: false,
    ...overrides,
  };
}

describe("decidirTest — chequeo 1 (confianza_suficiente)", () => {
  it("con confianza alta y SIN sesgo, no agenda test", () => {
    const d = decidirTest(base());
    expect(d.agendar).toBe(false);
    expect(d.motivoNo).toBe("confianza_suficiente");
  });

  it("BUG CORREGIDO: con confianza alta pero sesgo de infraestimación activo, sí agenda", () => {
    // Caso real: evidenceConfidence=44% (>= CONFIANZA_PARA_TEST=40%) pero con
    // banderas de infraestimación activas (sin_esfuerzo_largo + divergencia
    // externa). Antes del fix, el chequeo 1 cortaba el flujo aquí mismo y el
    // guard de sesgoInfraestimacion en el chequeo 2 nunca se alcanzaba.
    const d = decidirTest(base({ evidenceConfidence: 0.44, sesgoInfraestimacion: true }));
    expect(d.agendar).toBe(true);
    expect(d.motivoNo).toBeNull();
  });

  it("con confianza baja (sin sesgo), sigue el flujo normal más allá del chequeo 1", () => {
    const d = decidirTest(base({ evidenceConfidence: 0.20 }));
    // Con diasSinEvidenciaAlta=50 >= 42, el chequeo 2 tampoco bloquea: agenda.
    expect(d.agendar).toBe(true);
  });
});

describe("decidirTest — chequeo 2 (evidencia_reciente) sigue respetando el sesgo", () => {
  it("evidencia reciente (< 42 días) bloquea SIN sesgo", () => {
    const d = decidirTest(base({ evidenceConfidence: 0.20, diasSinEvidenciaAlta: 10 }));
    expect(d.agendar).toBe(false);
    expect(d.motivoNo).toBe("evidencia_reciente");
  });

  it("evidencia reciente (< 42 días) NO bloquea si hay sesgo de infraestimación", () => {
    const d = decidirTest(base({
      evidenceConfidence: 0.20, diasSinEvidenciaAlta: 10, sesgoInfraestimacion: true,
    }));
    expect(d.agendar).toBe(true);
  });
});

describe("decidirTest — guardrails de seguridad no los mueve el sesgo", () => {
  it("CTL insuficiente bloquea incluso con sesgo activo", () => {
    const d = decidirTest(base({ evidenceConfidence: 0.10, ctl: 5, sesgoInfraestimacion: true }));
    expect(d.agendar).toBe(false);
    expect(d.motivoNo).toBe("base_insuficiente");
  });

  it("readiness insuficiente bloquea incluso con sesgo activo", () => {
    const d = decidirTest(base({ evidenceConfidence: 0.10, readiness: 50, sesgoInfraestimacion: true }));
    expect(d.agendar).toBe(false);
    expect(d.motivoNo).toBe("readiness_insuficiente");
  });
});
