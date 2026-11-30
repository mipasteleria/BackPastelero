#!/usr/bin/env node
/**
 * Configuración de la terminal Mercado Pago Point.
 *
 * Se corre una sola vez, a mano, desde la computadora del local:
 *
 *   node scripts/pointSetup.js listar     → ve tus terminales y su modo
 *   node scripts/pointSetup.js pdv <id>   → préndele el modo PDV
 *
 * El modo PDV es lo que permite que el sistema le mande el cobro. De
 * fábrica la terminal viene en STANDALONE, que es "cobra sola y el
 * sistema no se entera".
 *
 * Solo lee y cambia el modo de operación: no mueve dinero.
 */

require("dotenv").config();
const mp = require("../src/utils/mercadoPagoPoint");

const [, , comando, arg] = process.argv;

async function listar() {
  const r = await mp.listarTerminales();
  const terminales = r?.data?.terminals || r?.terminals || [];

  if (terminales.length === 0) {
    console.log("No hay terminales en esta cuenta.");
    console.log("Vincula la terminal desde la app de Mercado Pago (escanea el QR que muestra) y vuelve a correr esto.");
    return;
  }

  console.log(`\n${terminales.length} terminal(es):\n`);
  for (const t of terminales) {
    const integrada = t.operating_mode === "PDV";
    console.log(`  ${integrada ? "✅" : "⚠️ "} ${t.id}`);
    console.log(`     modo: ${t.operating_mode}${integrada ? " (integrada: el sistema le manda el cobro)" : " (NO integrada)"}`);
    console.log(`     sucursal: ${t.store_id || "—"}   caja: ${t.pos_id || "—"}\n`);
  }

  const pdv = terminales.find((t) => t.operating_mode === "PDV");
  if (pdv) {
    console.log("Para conectarla, pon esto en las variables de entorno del backend:\n");
    console.log(`  MP_TERMINAL_ID=${pdv.id}\n`);
  } else {
    console.log("Ninguna está en modo PDV. Préndeselo con:\n");
    console.log(`  node scripts/pointSetup.js pdv ${terminales[0].id}\n`);
  }
}

async function pdv(id) {
  if (!id) {
    console.error("Falta el id de la terminal. Córrelo primero con: node scripts/pointSetup.js listar");
    process.exit(1);
  }
  await mp.setModoOperacion(id, "PDV");
  console.log(`\n✅ Modo PDV activado en ${id}\n`);
  console.log("Ahora:");
  console.log("  1. Reinicia la terminal.");
  console.log('  2. Verifica en "Más opciones > Configuraciones > Modo de vinculación" que diga "Punto de Venta (PDV)".');
  console.log(`  3. Pon MP_TERMINAL_ID=${id} en las variables de entorno del backend.\n`);
}

(async () => {
  try {
    if (comando === "listar") await listar();
    else if (comando === "pdv") await pdv(arg);
    else {
      console.log("Uso:");
      console.log("  node scripts/pointSetup.js listar     → ver terminales y su modo");
      console.log("  node scripts/pointSetup.js pdv <id>   → activar modo PDV");
      process.exit(1);
    }
  } catch (e) {
    console.error(`\n❌ ${e.message}`);
    if (e.mp) console.error(JSON.stringify(e.mp, null, 2));
    // 412 con "Only one pos-store with PDV mode ON" = ya hay otra
    // terminal en PDV en esa misma caja.
    process.exit(1);
  }
})();
