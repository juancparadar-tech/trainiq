import { describe, it, expect } from "vitest";
import { fechaDeSesion, semanaIdxDeFecha, lunesDeFecha } from "./sesiones";

describe("semanaIdxDeFecha — inversa de fechaDeSesion", () => {
  it("la fecha del lunes de inicioPlan es la semana 0", () => {
    expect(semanaIdxDeFecha("2026-07-06", "2026-07-06")).toBe(0); // 2026-07-06 es lunes
  });

  it("una fecha dentro de la misma semana calendario tambien es semana 0", () => {
    expect(semanaIdxDeFecha("2026-07-06", "2026-07-10")).toBe(0); // viernes de esa semana
  });

  it("la semana siguiente da indice 1", () => {
    expect(semanaIdxDeFecha("2026-07-06", "2026-07-13")).toBe(1);
  });

  it("es la inversa exacta de fechaDeSesion para cualquier semanaIdx/dia", () => {
    const inicioPlan = "2026-07-06";
    for (const idx of [0, 1, 2, 5, 12]) {
      for (const dia of ["MO", "WE", "SU"] as const) {
        const fecha = fechaDeSesion(inicioPlan, idx, dia);
        expect(semanaIdxDeFecha(inicioPlan, fecha)).toBe(idx);
      }
    }
  });

  it("caso real del bug: mover una sesion a una fecha de una semana futura sin vecinas da el indice correcto, no el de origen", () => {
    // inicioPlan un lunes; la sesion se mueve 3 semanas hacia adelante.
    const inicioPlan = "2026-08-03"; // lunes
    const destino = "2026-08-17";    // lunes, 2 semanas despues
    expect(semanaIdxDeFecha(inicioPlan, destino)).toBe(2);
  });
});

describe("lunesDeFecha", () => {
  it("un lunes se mapea a si mismo", () => {
    expect(lunesDeFecha("2026-08-17")).toBe("2026-08-17");
  });
  it("un domingo se mapea al lunes de esa misma semana", () => {
    expect(lunesDeFecha("2026-08-23")).toBe("2026-08-17");
  });
});
