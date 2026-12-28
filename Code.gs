/**
 * Backend Google Apps Script — Inventario Móvil de Tablets (502 equipos)
 * Hoja de cálculo: SPREADSHEET_ID / Pestaña: 'Inventario'
 * Columnas A:H:
 *   A (0): No. Etiqueta   (entero 1–502)
 *   B (1): Modelo         ('GHIA Vector 4G LTE' | 'ZUUM NOVUS TAB')
 *   C (2): CAJA/LOTE      (ej. 'Lote 1')
 *   D (3): IMEI 1         (string, guardado con ' inicial y formato '@')
 *   E (4): IMEI 2         (string, guardado con ' inicial y formato '@'; '' para ZUUM)
 *   F (5): S/N-CODIGO     (string, guardado con ' inicial y formato '@')
 *   G (6): Estado Reset   ('Pendiente' | 'Completado', por defecto 'Pendiente')
 *   H (7): Observaciones  (string)
 */

var SPREADSHEET_ID = '1f59kgIku7Tyx9-LCNsEILcWZY-YHhtoH5ffiLXFYPUw';
var SHEET_NAME = 'Inventario';

var NUM_COLUMNS = 8;
var MIN_ETIQUETA = 1;
var MAX_ETIQUETA = 502;
var LOCK_TIMEOUT_MS = 25000;

var MODELO_GHIA = 'GHIA Vector 4G LTE';
var MODELO_ZUUM = 'ZUUM NOVUS TAB';
var MODELOS_VALIDOS = [MODELO_GHIA, MODELO_ZUUM];

var ESTADO_DEFAULT = 'Pendiente';
var ESTADOS_VALIDOS = ['Pendiente', 'Completado'];

/**
 * Maneja peticiones GET.
 * Soporta ?action=status (acción por defecto si se omite).
 * @param {Object} e Evento HTTP de Apps Script.
 * @returns {TextOutput} Respuesta JSON.
 */
function doGet(e) {
  try {
    var action = (e && e.parameter && e.parameter.action)
      ? String(e.parameter.action).trim()
      : 'status';

    if (action !== 'status') {
      return jsonResponse_({
        ok: false,
        error: 'Acción no soportada: ' + action
      });
    }

    var sheet = getSheet_();
    var estado = readExistingData_(sheet);

    return jsonResponse_({
      ok: true,
      sheetName: SHEET_NAME,
      totalRegistros: estado.totalRegistros,
      ultimoNumeroEtiqueta: estado.ultimoNumeroEtiqueta,
      siguienteNumeroEtiqueta: estado.ultimoNumeroEtiqueta + 1,
      existentes: {
        imei1: estado.imei1List,
        imei2: estado.imei2List,
        snCodigo: estado.snList,
        etiquetas: estado.etiquetasList
      }
    });
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: getErrorMessage_(err)
    });
  }
}

/**
 * Maneja peticiones POST para inserción en lote (action: 'insertBatch').
 * Espera un cuerpo JSON enviado como text/plain;charset=utf-8 o application/json.
 * @param {Object} e Evento HTTP de Apps Script.
 * @returns {TextOutput} Respuesta JSON con resumen, insertadas, omitidas y errores.
 */
function doPost(e) {
  try {
    if (!e || !e.postData || typeof e.postData.contents !== 'string' || e.postData.contents.trim() === '') {
      return jsonResponse_({
        ok: false,
        error: 'Cuerpo de la petición vacío o inválido.'
      });
    }

    var body;
    try {
      body = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return jsonResponse_({
        ok: false,
        error: 'JSON inválido: ' + getErrorMessage_(parseErr)
      });
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse_({
        ok: false,
        error: 'El cuerpo JSON debe ser un objeto.'
      });
    }

    var hasAction = body.action !== undefined && body.action !== null && String(body.action).trim() !== '';
    var action = hasAction ? String(body.action).trim() : '';

    if (hasAction && action !== 'insertBatch') {
      return jsonResponse_({
        ok: false,
        error: 'Acción no soportada'
      });
    }

    if (!hasAction && !Array.isArray(body.registros)) {
      return jsonResponse_({
        ok: false,
        error: 'Acción no soportada'
      });
    }

    if (!Array.isArray(body.registros) || body.registros.length === 0) {
      return jsonResponse_({
        ok: false,
        error: 'El campo "registros" debe ser un arreglo no vacío.'
      });
    }

    var lock = LockService.getScriptLock();
    var lockAcquired = false;

    try {
      lock.waitLock(LOCK_TIMEOUT_MS);
      lockAcquired = true;

      var sheet = getSheet_();
      var existentes = readExistingData_(sheet);
      var resultado = processBatch_(sheet, body.registros, existentes);

      return jsonResponse_(resultado);
    } finally {
      if (lockAcquired || (typeof lock.hasLock === 'function' && lock.hasLock())) {
        lock.releaseLock();
      }
    }
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: getErrorMessage_(err)
    });
  }
}

/**
 * Función auxiliar para verificar desde el editor de Apps Script que el
 * SPREADSHEET_ID y la pestaña 'Inventario' responden correctamente (solo lectura).
 * @returns {Object} Resumen actual de la hoja.
 */
function testSetup() {
  var sheet = getSheet_();
  var estado = readExistingData_(sheet);
  var info = {
    ok: true,
    spreadsheetId: SPREADSHEET_ID,
    sheetName: sheet.getName(),
    totalRegistros: estado.totalRegistros,
    ultimoNumeroEtiqueta: estado.ultimoNumeroEtiqueta,
    siguienteNumeroEtiqueta: estado.ultimoNumeroEtiqueta + 1
  };
  if (typeof Logger !== 'undefined' && Logger && typeof Logger.log === 'function') {
    Logger.log(JSON.stringify(info, null, 2));
  }
  return info;
}

/**
 * Valida, deduplica e inserta en lote los registros recibidos.
 * @param {Sheet} sheet Pestaña destino.
 * @param {Array<Object>} registros Registros enviados en el lote.
 * @param {Object} existentes Estado leído previamente de la hoja.
 * @returns {Object} Respuesta estructurada para doPost.
 */
function processBatch_(sheet, registros, existentes) {
  var insertadas = [];
  var omitidas = [];
  var errores = [];
  var filasParaInsertar = [];

  var imeisHoja = existentes.imeisMap;
  var snHoja = existentes.snMap;
  var etiquetasHoja = existentes.etiquetasMap;

  var imeisLote = {};
  var snLote = {};
  var etiquetasLote = {};

  var ultimoNumeroEtiqueta = existentes.ultimoNumeroEtiqueta;
  var lastRow = sheet.getLastRow();
  var startRow = lastRow >= 1 ? lastRow + 1 : 2;
  if (startRow < 2) {
    startRow = 2;
  }

  for (var i = 0; i < registros.length; i++) {
    var reg = registros[i];

    if (!reg || typeof reg !== 'object' || Array.isArray(reg)) {
      errores.push({
        index: i,
        no_etiqueta: null,
        motivo: 'Registro inválido: se esperaba un objeto.'
      });
      continue;
    }

    var motivosError = [];
    var noEtiquetaRaw = reg.no_etiqueta;
    var noEtiqueta = parseEtiqueta_(noEtiquetaRaw);
    if (noEtiqueta === null) {
      motivosError.push(
        'No. Etiqueta inválido (debe ser un entero entre ' + MIN_ETIQUETA + ' y ' + MAX_ETIQUETA + ').'
      );
    }

    var modelo = toTrimmedString_(reg.modelo);
    if (!inArray_(MODELOS_VALIDOS, modelo)) {
      motivosError.push(
        'Modelo inválido (permitidos: "' + MODELO_GHIA + '" o "' + MODELO_ZUUM + '").'
      );
    }

    var cajaLote = toTrimmedString_(reg.caja_lote);
    if (cajaLote === '') {
      motivosError.push('CAJA/LOTE es obligatorio.');
    }

    var imei1 = stripApostrophe_(reg.imei_1);
    if (imei1 === '') {
      motivosError.push('IMEI 1 es obligatorio.');
    }

    var imei2 = (modelo === MODELO_ZUUM) ? '' : stripApostrophe_(reg.imei_2);

    var snCodigo = stripApostrophe_(reg.sn_codigo);
    if (snCodigo === '') {
      motivosError.push('S/N-CODIGO es obligatorio.');
    }

    var estadoResetRaw = toTrimmedString_(reg.estado_reset);
    var estadoReset = estadoResetRaw === '' ? ESTADO_DEFAULT : estadoResetRaw;
    if (!inArray_(ESTADOS_VALIDOS, estadoReset)) {
      motivosError.push('Estado Reset inválido (permitidos: "Pendiente" o "Completado").');
    }

    var observaciones = toTrimmedString_(reg.observaciones);

    if (modelo === MODELO_GHIA && imei1 !== '' && imei2 !== '' && imei2 === imei1) {
      motivosError.push('IMEI 2 no puede ser igual a IMEI 1.');
    }

    if (motivosError.length > 0) {
      errores.push({
        index: i,
        no_etiqueta: noEtiqueta !== null ? noEtiqueta : (noEtiquetaRaw !== undefined ? noEtiquetaRaw : null),
        motivo: motivosError.join(' ')
      });
      continue;
    }

    var etiquetaKey = String(noEtiqueta);
    var snKey = snCodigo.toUpperCase();
    var motivoDuplicado = findDuplicateReason_(
      etiquetaKey,
      imei1,
      imei2,
      snCodigo,
      snKey,
      etiquetasHoja,
      imeisHoja,
      snHoja,
      etiquetasLote,
      imeisLote,
      snLote
    );

    if (motivoDuplicado !== '') {
      omitidas.push({
        index: i,
        no_etiqueta: noEtiqueta,
        imei_1: imei1,
        sn_codigo: snCodigo,
        motivo: motivoDuplicado
      });
      continue;
    }

    // Registrar valores aceptados para prevenir duplicados dentro del mismo lote.
    etiquetasLote[etiquetaKey] = true;
    imeisLote[imei1] = true;
    if (imei2 !== '') {
      imeisLote[imei2] = true;
    }
    snLote[snKey] = true;

    var filaDestino = startRow + filasParaInsertar.length;
    filasParaInsertar.push([
      noEtiqueta,
      modelo,
      cajaLote,
      withLeadingApostrophe_(imei1),
      withLeadingApostrophe_(imei2),
      withLeadingApostrophe_(snCodigo),
      estadoReset,
      observaciones
    ]);

    insertadas.push({
      index: i,
      fila: filaDestino,
      no_etiqueta: noEtiqueta,
      imei_1: imei1,
      sn_codigo: snCodigo
    });

    if (noEtiqueta > ultimoNumeroEtiqueta) {
      ultimoNumeroEtiqueta = noEtiqueta;
    }
  }

  // Escritura en lote única: primero formato texto '@' en D:F y luego valores en A:H.
  if (filasParaInsertar.length > 0) {
    sheet.getRange(startRow, 4, filasParaInsertar.length, 3).setNumberFormat('@');
    sheet.getRange(startRow, 1, filasParaInsertar.length, NUM_COLUMNS).setValues(filasParaInsertar);
  }

  return {
    ok: true,
    resumen: {
      recibidos: registros.length,
      insertados: insertadas.length,
      omitidos: omitidas.length,
      errores: errores.length
    },
    insertadas: insertadas,
    omitidas: omitidas,
    errores: errores,
    siguienteNumeroEtiqueta: ultimoNumeroEtiqueta + 1
  };
}

/**
 * Comprueba si un registro duplica etiqueta, IMEI 1, IMEI 2 o S/N-CODIGO
 * contra los registros de la hoja o los ya aceptados en el lote actual.
 * @returns {string} Motivo del duplicado, o '' si no hay conflicto.
 */
function findDuplicateReason_(
  etiquetaKey,
  imei1,
  imei2,
  snCodigo,
  snKey,
  etiquetasHoja,
  imeisHoja,
  snHoja,
  etiquetasLote,
  imeisLote,
  snLote
) {
  if (hasKey_(etiquetasHoja, etiquetaKey)) {
    return 'No. Etiqueta ' + etiquetaKey + ' ya existe en la hoja.';
  }
  if (hasKey_(etiquetasLote, etiquetaKey)) {
    return 'No. Etiqueta ' + etiquetaKey + ' duplicada dentro del mismo lote.';
  }
  if (hasKey_(imeisHoja, imei1)) {
    return 'IMEI 1 (' + imei1 + ') ya existe en la hoja (IMEI 1 o IMEI 2).';
  }
  if (hasKey_(imeisLote, imei1)) {
    return 'IMEI 1 (' + imei1 + ') duplicado dentro del mismo lote.';
  }
  if (imei2 !== '') {
    if (hasKey_(imeisHoja, imei2)) {
      return 'IMEI 2 (' + imei2 + ') ya existe en la hoja (IMEI 1 o IMEI 2).';
    }
    if (hasKey_(imeisLote, imei2)) {
      return 'IMEI 2 (' + imei2 + ') duplicado dentro del mismo lote.';
    }
  }
  if (hasKey_(snHoja, snKey)) {
    return 'S/N-CODIGO (' + snCodigo + ') ya existe en la hoja.';
  }
  if (hasKey_(snLote, snKey)) {
    return 'S/N-CODIGO (' + snCodigo + ') duplicado dentro del mismo lote.';
  }
  return '';
}

/**
 * Abre la hoja de cálculo configurada y obtiene la pestaña 'Inventario'.
 * @returns {Sheet} Instancia de la pestaña.
 */
function getSheet_() {
  var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    throw new Error('No se encontró la pestaña "' + SHEET_NAME + '" en la hoja de cálculo.');
  }
  return sheet;
}

/**
 * Lee todos los registros existentes (desde la fila 2) y construye índices de búsqueda.
 * Maneja hojas vacías o con únicamente la fila de encabezados sin fallar.
 * @param {Sheet} sheet Pestaña 'Inventario'.
 * @returns {Object} Totales, listas limpias y mapas de duplicados.
 */
function readExistingData_(sheet) {
  var imei1List = [];
  var imei2List = [];
  var snList = [];
  var etiquetasList = [];

  var imei1Seen = {};
  var imei2Seen = {};
  var snSeen = {};
  var etiquetasMap = {};
  var imeisMap = {};
  var snMap = {};

  var totalRegistros = 0;
  var ultimoNumeroEtiqueta = 0;

  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) {
    return {
      totalRegistros: 0,
      ultimoNumeroEtiqueta: 0,
      imei1List: imei1List,
      imei2List: imei2List,
      snList: snList,
      etiquetasList: etiquetasList,
      imeisMap: imeisMap,
      snMap: snMap,
      etiquetasMap: etiquetasMap
    };
  }

  var values = sheet.getRange(2, 1, lastRow - 1, NUM_COLUMNS).getValues();

  for (var i = 0; i < values.length; i++) {
    var row = values[i] || [];
    if (isEmptyRow_(row)) {
      continue;
    }

    totalRegistros++;

    var etiqueta = parsePositiveInt_(row[0]);
    if (etiqueta !== null) {
      var etiquetaKey = String(etiqueta);
      if (!hasKey_(etiquetasMap, etiquetaKey)) {
        etiquetasMap[etiquetaKey] = true;
        etiquetasList.push(etiqueta);
      }
      if (etiqueta > ultimoNumeroEtiqueta) {
        ultimoNumeroEtiqueta = etiqueta;
      }
    }

    var imei1 = stripApostrophe_(row[3]);
    if (imei1 !== '') {
      imeisMap[imei1] = true;
      if (!hasKey_(imei1Seen, imei1)) {
        imei1Seen[imei1] = true;
        imei1List.push(imei1);
      }
    }

    var imei2 = stripApostrophe_(row[4]);
    if (imei2 !== '') {
      imeisMap[imei2] = true;
      if (!hasKey_(imei2Seen, imei2)) {
        imei2Seen[imei2] = true;
        imei2List.push(imei2);
      }
    }

    var snCodigo = stripApostrophe_(row[5]);
    if (snCodigo !== '') {
      var snKey = snCodigo.toUpperCase();
      snMap[snKey] = true;
      if (!hasKey_(snSeen, snKey)) {
        snSeen[snKey] = true;
        snList.push(snCodigo);
      }
    }
  }

  return {
    totalRegistros: totalRegistros,
    ultimoNumeroEtiqueta: ultimoNumeroEtiqueta,
    imei1List: imei1List,
    imei2List: imei2List,
    snList: snList,
    etiquetasList: etiquetasList,
    imeisMap: imeisMap,
    snMap: snMap,
    etiquetasMap: etiquetasMap
  };
}

/**
 * Elimina espacios externos y cualquier apóstrofe inicial usado para forzar texto en Sheets.
 * Siempre devuelve un string.
 * @param {*} value Valor a normalizar.
 * @returns {string}
 */
function stripApostrophe_(value) {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value).trim().replace(/^'+/, '').trim();
}

/**
 * Antepone un único apóstrofe inicial a strings no vacíos para preservar formato texto.
 * @param {*} value Valor a formatear.
 * @returns {string}
 */
function withLeadingApostrophe_(value) {
  var limpio = stripApostrophe_(value);
  return limpio === '' ? '' : "'" + limpio;
}

/**
 * Convierte cualquier valor a string recortado ('' para null/undefined).
 * @param {*} value Valor de entrada.
 * @returns {string}
 */
function toTrimmedString_(value) {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value).trim();
}

/**
 * Parsea un entero positivo válido (>= 1) o devuelve null.
 * @param {*} value Valor de la celda o JSON.
 * @returns {number|null}
 */
function parsePositiveInt_(value) {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return null;
  }
  var n;
  if (typeof value === 'number') {
    if (!isFinite(value) || Math.floor(value) !== value) {
      return null;
    }
    n = value;
  } else {
    var s = String(value).trim();
    if (!/^\d+$/.test(s)) {
      return null;
    }
    n = Number(s);
    if (!isFinite(n) || Math.floor(n) !== n) {
      return null;
    }
  }
  return n >= 1 ? n : null;
}

/**
 * Valida que el número de etiqueta sea un entero entre MIN_ETIQUETA y MAX_ETIQUETA.
 * @param {*} value Valor recibido.
 * @returns {number|null}
 */
function parseEtiqueta_(value) {
  var n = parsePositiveInt_(value);
  if (n === null || n < MIN_ETIQUETA || n > MAX_ETIQUETA) {
    return null;
  }
  return n;
}

/**
 * Determina si todas las celdas A:H de una fila están vacías.
 * @param {Array} row Fila leída desde Sheets.
 * @returns {boolean}
 */
function isEmptyRow_(row) {
  for (var i = 0; i < NUM_COLUMNS; i++) {
    var val = row[i];
    if (val !== null && val !== undefined && String(val).trim() !== '') {
      return false;
    }
  }
  return true;
}

/**
 * Verifica pertenencia de una clave propia en un mapa plano.
 * @param {Object} map Mapa de claves.
 * @param {string} key Clave a consultar.
 * @returns {boolean}
 */
function hasKey_(map, key) {
  return Object.prototype.hasOwnProperty.call(map, key);
}

/**
 * Verifica si un valor está incluido en un arreglo.
 * @param {Array} arr Arreglo de valores permitidos.
 * @param {*} value Valor a buscar.
 * @returns {boolean}
 */
function inArray_(arr, value) {
  for (var i = 0; i < arr.length; i++) {
    if (arr[i] === value) {
      return true;
    }
  }
  return false;
}

/**
 * Extrae el mensaje legible de una excepción.
 * @param {*} err Error capturado.
 * @returns {string}
 */
function getErrorMessage_(err) {
  if (err && typeof err === 'object' && err.message) {
    return String(err.message);
  }
  return String(err);
}

/**
 * Construye una respuesta HTTP JSON compatible con Google Apps Script.
 * @param {Object} payload Objeto serializable.
 * @returns {TextOutput}
 */
function jsonResponse_(payload) {
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}
