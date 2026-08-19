import { describe, it, expect } from "vitest";
import { CATALOGO, type Paso } from "./catalogo";

/**
 * "Carrera negativa" (negative split): el coach confirmó que el
 * direccionamiento fisiológico es correr TODO en zona 2 -- lo único que se
 * ajusta es el ritmo dentro de esa zona (ago 2026). Antes las dos mitades
 * llevaban exactamente el mismo `zona: 2` sin ningún campo que las
 * distinguiera, así que el motor les asignaba el MISMO rango de ritmo (ver
 * motorV3.ts, paceDe) y la sesión nunca podía expresar un negative split de
 * verdad. Ahora usa `sesgo` para tomar la mitad lenta/rápida de la banda de
 * la zona sin cruzar de zona. Este test fija ese contrato.
 */
describe("Carrera negativa — sesgo dentro de zona 2 (ago 2026)", () => {
  const plantilla = CATALOGO.find((p) => p.id === "larga-negativa");
  if (!plantilla) throw new Error("no existe la plantilla larga-negativa");

  const pasos = plantilla.construir(90, {} as any) as Paso[];
  const principales = pasos.filter((p) => p.tipo === "principal");

  it("tiene exactamente dos bloques principales", () => {
    expect(principales.length).toBe(2);
  });

  it("las dos mitades se quedan en zona 2 (el coach: 'trabajar en zona 2')", () => {
    for (const p of principales) expect(p.zona).toBe(2);
  });

  it("la primera mitad lleva sesgo 'lento' y la segunda 'rapido'", () => {
    expect(principales[0].sesgo).toBe("lento");
    expect(principales[1].sesgo).toBe("rapido");
  });

  it("ninguna otra plantilla usa sesgo por accidente", () => {
    for (const p of CATALOGO) {
      if (p.id === "larga-negativa") continue;
      const suyos = p.construir(60, {} as any) as Paso[];
      for (const paso of suyos) expect(paso.sesgo).toBeUndefined();
    }
  });
});
