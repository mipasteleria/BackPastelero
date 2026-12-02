const Receta = require("../models/recetas/recetas");

/**
 * Resuelve la materia prima de un postre hecho de UNA O VARIAS recetas.
 *
 * Nació por los surtidos: una caja de galletas variadas lleva 4 de una
 * receta, 4 de otra y 4 de otra. Con un solo `recetaId` eso no se podía
 * costear, y había que meter el costo a mano — que es justo lo que el
 * costeo existe para evitar.
 *
 * Mismo trato que el empaque: si hay renglones en `recetas` mandan
 * ellos; si no, se usa el `recetaId` + `cantidadReceta` de siempre. Así
 * los postres ya dados de alta siguen costeando igual sin tocarlos.
 */

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Los renglones a usar, vengan de donde vengan. */
function normalizarRenglones(postre) {
  const filas = Array.isArray(postre?.recetas) ? postre.recetas.filter((r) => r?.recetaId) : [];
  if (filas.length > 0) {
    return filas.map((r) => ({ recetaId: r.recetaId, cantidad: Number(r.cantidad) || 0 }));
  }
  if (postre?.recetaId) {
    return [{ recetaId: postre.recetaId, cantidad: Number(postre.cantidadReceta) || 1 }];
  }
  return [];
}

/**
 * Costea los renglones y resuelve el margen.
 *
 * Sobre el margen: con una sola receta se usaba el `profit_margin` de
 * esa receta. Con varias puede haber varios distintos, y elegir uno a
 * escondidas sería inventar. Si todas coinciden se usa ese; si no,
 * se cae al global y se avisa, para que el admin decida.
 */
async function costearRecetasDePostre(postre, markupGlobal) {
  const filas = normalizarRenglones(postre);
  if (filas.length === 0) {
    return { renglones: [], costoMateriaPrima: 0, markupRecetas: null, markupsDifieren: false, advertencias: [] };
  }

  const ids = filas.map((f) => f.recetaId);
  const recetas = await Receta.find({ _id: { $in: ids } })
    .select("nombre_receta total_cost portions unidadRendimiento profit_margin")
    .lean();
  const porId = new Map(recetas.map((r) => [String(r._id), r]));

  const renglones = [];
  const advertencias = [];
  let costoMateriaPrima = 0;
  const margenes = [];

  for (const fila of filas) {
    const r = porId.get(String(fila.recetaId));
    if (!r) {
      advertencias.push("Una receta vinculada ya no existe; ese renglón no suma al costo.");
      continue;
    }
    if (!(r.portions > 0)) {
      advertencias.push(`"${r.nombre_receta}" no tiene rendimiento válido; ese renglón no suma al costo.`);
      continue;
    }

    const costoUnitario = r.total_cost / r.portions;
    // El subtotal se redondea, pero la suma se hace con el valor exacto:
    // con 3 o 4 renglones, redondear antes de sumar corre el costo unos
    // centavos, y esos centavos se multiplican por el markup.
    costoMateriaPrima += costoUnitario * fila.cantidad;

    if (typeof r.profit_margin === "number" && r.profit_margin >= 0) margenes.push(r.profit_margin);

    renglones.push({
      recetaId: r._id,
      nombre: r.nombre_receta,
      cantidad: fila.cantidad,
      unidad: r.unidadRendimiento || "porcion",
      portions: r.portions,
      totalCost: r.total_cost,
      costoUnitario: round2(costoUnitario),
      subtotal: round2(costoUnitario * fila.cantidad),
    });
  }

  const unicos = [...new Set(margenes)];
  const markupsDifieren = unicos.length > 1;
  if (markupsDifieren) {
    advertencias.push(
      `Las recetas traen márgenes distintos (${unicos.join("%, ")}%). Se usó ${markupGlobal}% para todo el postre; cámbialo si quieres otro.`
    );
  }

  return {
    renglones,
    costoMateriaPrima: round2(costoMateriaPrima),
    costoMateriaPrimaExacto: costoMateriaPrima,
    markupRecetas: unicos.length === 1 ? unicos[0] : null,
    markupsDifieren,
    advertencias,
  };
}

module.exports = { costearRecetasDePostre, normalizarRenglones };
