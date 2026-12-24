/**
 * Validación de CLABE interbancaria (México).
 *
 * Existe por una razón concreta: si la dueña se equivoca en un dígito,
 * el comprobante le enseñará esa CLABE equivocada a cada clienta, y el
 * dinero se va a una cuenta que no es suya o se rechaza. Para cuando se
 * note, ya pasaron varios pedidos. Vale más detenerlo al capturarlo.
 */

/**
 * Catálogo de bancos por los 3 primeros dígitos. No está completo a
 * propósito: solo los de uso común en el país. Un código que no esté
 * aquí NO se rechaza —el catálogo oficial cambia y no queremos
 * bloquear a nadie por estar desactualizados—, simplemente no se
 * confirma el nombre del banco.
 */
const BANCOS = {
  "002": "Banamex", "006": "Bancomext", "009": "Banobras", "012": "BBVA",
  "014": "Santander", "019": "Banjército", "021": "HSBC", "030": "Bajío",
  "036": "Inbursa", "042": "Mifel", "044": "Scotiabank", "058": "Banregio",
  "059": "Invex", "060": "Bansi", "062": "Afirme", "072": "Banorte",
  "106": "Bank of America", "127": "Azteca", "132": "Multiva",
  "137": "BanCoppel", "138": "ABC Capital", "143": "CIBanco",
  "147": "Bankaool", "166": "Banco del Bienestar", "646": "STP",
  "710": "NVIO", "722": "Mercado Pago", "812": "BBVA Bancomer",
};

/**
 * Dígito verificador de una CLABE.
 *
 * Los primeros 17 dígitos se multiplican por 3, 7, 1 en ciclo; de cada
 * producto se toma la última cifra y se suman. El verificador es lo que
 * falta para llegar a la siguiente decena. Es el mismo cálculo que hace
 * el banco, así que atrapa casi cualquier dígito cambiado o traspuesto.
 */
function digitoVerificador(primeros17) {
  const pesos = [3, 7, 1];
  let suma = 0;
  for (let i = 0; i < 17; i++) {
    suma += (Number(primeros17[i]) * pesos[i % 3]) % 10;
  }
  return (10 - (suma % 10)) % 10;
}

/**
 * Revisa una CLABE.
 *
 * @returns {{ valida: boolean, motivo?: string, banco?: string }}
 */
function validarClabe(valor) {
  const c = String(valor || "").replace(/[\s-]/g, "");

  if (!c) return { valida: false, motivo: "Falta la CLABE." };
  if (!/^\d+$/.test(c)) {
    return { valida: false, motivo: "La CLABE solo lleva números." };
  }
  if (c.length !== 18) {
    return {
      valida: false,
      motivo: `La CLABE son 18 dígitos y escribiste ${c.length}.`,
    };
  }
  if (digitoVerificador(c.slice(0, 17)) !== Number(c[17])) {
    // El mensaje no dice "dígito verificador": a quien la captura no le
    // sirve ese término, le sirve saber que hay un número mal.
    return {
      valida: false,
      motivo: "Esa CLABE tiene algún número equivocado. Revísala en tu app del banco.",
    };
  }

  return { valida: true, banco: BANCOS[c.slice(0, 3)] };
}

module.exports = { validarClabe, digitoVerificador };
