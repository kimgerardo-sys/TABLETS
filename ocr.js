(function (root) {
  'use strict';

  var DEFAULT_MODEL = 'gemini-3.8-flash';

  var MODELS = {
    GHIA: 'GHIA Vector 4G LTE',
    ZUUM: 'ZUUM NOVUS TAB'
  };

  var ENDPOINT_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
  var MAX_UNCOMPRESSED_PNG_BYTES = 1.5 * 1024 * 1024;

  var OCR_PROMPT = [
    'Eres un sistema experto de OCR y clasificación visual para el inventario móvil de tablets.',
    'Analiza la imagen (JPG o PNG) de la etiqueta del dispositivo y extrae únicamente los datos visibles con máxima precisión.',
    '',
    'Reglas de clasificación de etiqueta y modelo:',
    '1. Etiqueta BLANCA con los campos "IMEI1", "IMEI2" y "S/N:":',
    '   - etiqueta_color: "blanca"',
    '   - modelo: "GHIA Vector 4G LTE"',
    '   - imei_1: valor de IMEI1',
    '   - imei_2: valor de IMEI2',
    '   - sn_codigo: valor de S/N:',
    '2. Etiqueta NEGRA con los campos "Modelo: NOVUS TAB", "Código:" e "IMEI:":',
    '   - etiqueta_color: "negra"',
    '   - modelo: "ZUUM NOVUS TAB"',
    '   - imei_1: valor de IMEI:',
    '   - imei_2: "" (cadena vacía, esta etiqueta solo tiene un IMEI)',
    '   - sn_codigo: valor de Código:',
    '3. Si el color de la etiqueta o el modelo no se pueden determinar con certeza:',
    '   - etiqueta_color: "desconocida" (si tampoco se distingue el color)',
    '   - modelo: "DESCONOCIDO" (si no se puede confirmar el modelo)',
    '   - requiere_revision: true',
    '   - Explica la incertidumbre en observaciones y agrégala en motivos_revision.',
    '',
    'Reglas estrictas de extracción de campos:',
    '- Devuelve TODOS los campos como texto plano (strings), nunca como números.',
    '- Conserva exactamente todos los ceros a la izquierda (tanto en IMEIs como en S/N o Código).',
    '- Devuelve imei_1 e imei_2 sin espacios ni guiones.',
    '- NUNCA inventes, supongas ni autocompletes dígitos o caracteres ilegibles. Si un carácter no se lee con certeza, conserva lo legible o marca la duda sin adivinar.',
    '- Presta especial atención a confusiones visuales frecuentes como 0/O y 1/I/l. Si algún carácter es ambiguo, no lo corrijas silenciosamente: marca requiere_revision: true, agrega el motivo en motivos_revision y descríbelo en observaciones.',
    '- Verifica si cada IMEI requerido tiene exactamente 15 dígitos numéricos. Si falta, está recortado o tiene una longitud distinta de 15 dígitos, marca requiere_revision: true y explícalo en motivos_revision y observaciones.',
    '- Si hay reflejos, brillo, sombras, borrosidad, desenfoque, inclinación extrema, etiqueta dañada o texto recortado, marca requiere_revision: true, lista cada problema en motivos_revision y descríbelo claramente en observaciones.',
    '- Si todos los datos requeridos son nítidos, completos, consistentes y sin ambigüedad, usa requiere_revision: false, motivos_revision: [], observaciones: "" y confianza: "alta".',
    '- Usa confianza "alta" solo cuando la lectura sea completamente nítida y segura; "media" si hay dudas menores o condiciones regulares; "baja" si la imagen es difícil de leer, incompleta o muy ambigua.',
    '',
    'Responde exclusivamente con un objeto JSON válido que cumpla el esquema solicitado.'
  ].join('\n');

  var RESPONSE_SCHEMA = {
    type: 'OBJECT',
    properties: {
      etiqueta_color: {
        type: 'STRING',
        enum: ['blanca', 'negra', 'desconocida'],
        description: 'Color identificado de la etiqueta física: blanca (GHIA), negra (ZUUM) o desconocida.'
      },
      modelo: {
        type: 'STRING',
        enum: ['GHIA Vector 4G LTE', 'ZUUM NOVUS TAB', 'DESCONOCIDO'],
        description: 'Modelo exacto de la tablet según la etiqueta, o "DESCONOCIDO" si no puede determinarse con certeza.'
      },
      imei_1: {
        type: 'STRING',
        description: 'IMEI principal como string puro sin espacios ni guiones, conservando ceros a la izquierda.'
      },
      imei_2: {
        type: 'STRING',
        description: 'Segundo IMEI para etiquetas blancas GHIA como string puro sin espacios ni guiones. Cadena vacía para etiquetas negras ZUUM.'
      },
      sn_codigo: {
        type: 'STRING',
        description: 'Valor de S/N: (etiqueta blanca GHIA) o Código: (etiqueta negra ZUUM), conservando ceros a la izquierda.'
      },
      requiere_revision: {
        type: 'BOOLEAN',
        description: 'true si existe duda, reflejo, borrosidad, recorte, caracteres ambiguos (0/O, 1/I/l), longitud de IMEI inválida o modelo/color incierto.'
      },
      motivos_revision: {
        type: 'ARRAY',
        items: {
          type: 'STRING'
        },
        description: 'Lista concisa de motivos por los que se requiere revisión manual.'
      },
      observaciones: {
        type: 'STRING',
        description: 'Explicación clara de problemas visuales, dudas de lectura o inconsistencias detectadas.'
      },
      confianza: {
        type: 'STRING',
        enum: ['alta', 'media', 'baja'],
        description: 'Nivel global de confianza en la lectura OCR.'
      }
    },
    required: [
      'etiqueta_color',
      'modelo',
      'imei_1',
      'imei_2',
      'sn_codigo',
      'requiere_revision',
      'motivos_revision',
      'observaciones',
      'confianza'
    ]
  };

  function toStr(value) {
    if (value === null || value === undefined) {
      return '';
    }
    return String(value);
  }

  function isValidLuhn(digits) {
    if (typeof digits !== 'string' || !/^\d{15}$/.test(digits)) {
      return false;
    }
    var sum = 0;
    var shouldDouble = false;
    for (var i = digits.length - 1; i >= 0; i -= 1) {
      var digit = digits.charCodeAt(i) - 48;
      if (shouldDouble) {
        digit *= 2;
        if (digit > 9) {
          digit -= 9;
        }
      }
      sum += digit;
      shouldDouble = !shouldDouble;
    }
    return sum % 10 === 0;
  }

  function normalizeColor(rawColor) {
    var val = toStr(rawColor).trim().toLowerCase();
    if (val === 'blanca' || val === 'blanco' || val === 'white') {
      return 'blanca';
    }
    if (val === 'negra' || val === 'negro' || val === 'black') {
      return 'negra';
    }
    if (val === 'desconocida' || val === 'desconocido' || val === 'unknown') {
      return 'desconocida';
    }
    return 'desconocida';
  }

  function normalizeModel(rawModel, etiquetaColor) {
    var trimmed = toStr(rawModel).trim();
    var lower = trimmed.toLowerCase();

    if (trimmed === MODELS.GHIA || (lower.indexOf('ghia') !== -1 && lower.indexOf('vector') !== -1)) {
      return MODELS.GHIA;
    }
    if (trimmed === MODELS.ZUUM || lower.indexOf('novus') !== -1 || lower.indexOf('zuum') !== -1) {
      return MODELS.ZUUM;
    }

    if (lower.indexOf('ghia') !== -1) {
      return MODELS.GHIA;
    }

    if (etiquetaColor === 'blanca') {
      return MODELS.GHIA;
    }
    if (etiquetaColor === 'negra') {
      return MODELS.ZUUM;
    }
    return '';
  }

  function addUniqueReason(list, seen, reason) {
    var cleaned = toStr(reason).trim();
    if (!cleaned) {
      return;
    }
    var key = cleaned.toLowerCase();
    if (!seen[key]) {
      seen[key] = true;
      list.push(cleaned);
    }
  }

  function inspectImei(rawValue, label, addReason) {
    var rawStr = toStr(rawValue).trim();
    var noSpaces = rawStr.replace(/\s+/g, '');
    var compact = rawStr.replace(/[\s-]+/g, '');

    if (compact === '') {
      return { value: '', empty: true, hasIssue: false };
    }

    var hasAmbiguousO = /[Oo]/.test(compact);
    var hasAmbiguousI = /[Iil]/.test(compact);
    var hasOtherNonDigit = /[^0-9OoIil]/.test(compact);
    var hasIssue = false;

    if (hasAmbiguousO) {
      addReason(label + ' contiene dígitos dudosos (0/O)');
      hasIssue = true;
    }
    if (hasAmbiguousI) {
      addReason(label + ' contiene dígitos dudosos (1/I)');
      hasIssue = true;
    }
    if (hasOtherNonDigit) {
      addReason(label + ' contiene caracteres no numéricos');
      hasIssue = true;
    }

    var resultValue = (hasAmbiguousO || hasAmbiguousI || hasOtherNonDigit) ? noSpaces : compact;

    if (compact.length !== 15) {
      if (/^\d+$/.test(compact)) {
        addReason(label + ' con longitud inválida (' + compact.length + ' dígitos; se esperan 15)');
      } else {
        addReason(label + ' con longitud inválida (' + compact.length + ' caracteres; se esperan 15 dígitos)');
      }
      hasIssue = true;
    } else if (!hasIssue && !isValidLuhn(compact)) {
      addReason(label + ' con dígito verificador Luhn inválido');
      hasIssue = true;
    }

    return { value: resultValue, empty: false, hasIssue: hasIssue };
  }

  function validateAndNormalizeResult(raw) {
    var src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};

    var motivos = [];
    var seenMotivos = Object.create(null);
    var localMotivos = [];
    var seenLocal = Object.create(null);
    var requiereRevision = src.requiere_revision === true;

    function addModelReason(reason) {
      addUniqueReason(motivos, seenMotivos, reason);
    }

    function addLocalReason(reason) {
      addUniqueReason(motivos, seenMotivos, reason);
      addUniqueReason(localMotivos, seenLocal, reason);
      requiereRevision = true;
    }

    if (Array.isArray(src.motivos_revision)) {
      for (var i = 0; i < src.motivos_revision.length; i += 1) {
        addModelReason(src.motivos_revision[i]);
      }
    }

    var etiquetaColor = normalizeColor(src.etiqueta_color);
    if (etiquetaColor === 'desconocida') {
      addLocalReason('Color de etiqueta desconocido');
    }

    var modelo = normalizeModel(src.modelo, etiquetaColor);
    if (modelo !== MODELS.GHIA && modelo !== MODELS.ZUUM) {
      modelo = '';
      addLocalReason('Modelo no identificado con certeza');
    } else if (etiquetaColor === 'blanca' && modelo === MODELS.ZUUM) {
      addLocalReason('Inconsistencia entre etiqueta blanca y modelo ZUUM NOVUS TAB');
    } else if (etiquetaColor === 'negra' && modelo === MODELS.GHIA) {
      addLocalReason('Inconsistencia entre etiqueta negra y modelo GHIA Vector 4G LTE');
    }

    var imei1Info = inspectImei(src.imei_1, 'IMEI 1', addLocalReason);
    var imei1 = imei1Info.value;
    if (imei1Info.empty) {
      addLocalReason('IMEI 1 no detectado');
    }

    var imei2 = '';
    var rawImei2Trimmed = toStr(src.imei_2).trim();
    if (modelo === MODELS.ZUUM) {
      imei2 = '';
      if (rawImei2Trimmed !== '') {
        addLocalReason('Etiqueta ZUUM: IMEI 2 descartado (solo aplica a GHIA)');
      }
    } else {
      var imei2Info = inspectImei(src.imei_2, 'IMEI 2', addLocalReason);
      imei2 = imei2Info.value;
      if (modelo === MODELS.GHIA && imei2Info.empty) {
        addLocalReason('IMEI 2 faltante en etiqueta GHIA');
      }
    }

    if (modelo === MODELS.GHIA && imei1 !== '' && imei2 !== '' && imei1 === imei2) {
      addLocalReason('IMEI 1 e IMEI 2 son idénticos');
    }

    var snCodigo = toStr(src.sn_codigo).trim();
    if (snCodigo === '') {
      addLocalReason('S/N-CODIGO no detectado');
    }

    var rawConfianza = toStr(src.confianza).trim().toLowerCase();
    var confianza = 'alta';
    if (rawConfianza === 'alta' || rawConfianza === 'media' || rawConfianza === 'baja') {
      confianza = rawConfianza;
    } else if (rawConfianza !== '') {
      confianza = 'baja';
    }

    if (confianza === 'baja') {
      requiereRevision = true;
      addUniqueReason(motivos, seenMotivos, 'Confianza baja en la lectura OCR');
      addUniqueReason(localMotivos, seenLocal, 'Confianza baja en la lectura OCR');
    } else if (confianza === 'media' && !requiereRevision) {
      requiereRevision = true;
      addUniqueReason(motivos, seenMotivos, 'Confianza media en la lectura OCR');
      addUniqueReason(localMotivos, seenLocal, 'Confianza media en la lectura OCR');
    }

    if (requiereRevision && confianza === 'alta') {
      confianza = 'media';
    }

    var observacionesBase = toStr(src.observaciones).trim();
    var observacionesPartes = [];
    if (observacionesBase !== '') {
      observacionesPartes.push(observacionesBase);
    }

    var obsLower = observacionesBase.toLowerCase();
    for (var j = 0; j < localMotivos.length; j += 1) {
      var motivo = localMotivos[j];
      if (obsLower.indexOf(motivo.toLowerCase()) === -1) {
        observacionesPartes.push(motivo);
        obsLower += ' ' + motivo.toLowerCase();
      }
    }

    var observaciones = observacionesPartes.join('; ');
    if (requiereRevision && observaciones === '') {
      if (motivos.length > 0) {
        observaciones = motivos.join('; ');
      } else {
        var fallbackMotivo = 'Revisión manual solicitada por el modelo';
        addModelReason(fallbackMotivo);
        observaciones = fallbackMotivo;
      }
    }

    return {
      etiqueta_color: etiquetaColor,
      modelo: modelo,
      imei_1: imei1,
      imei_2: imei2,
      sn_codigo: snCodigo,
      requiere_revision: requiereRevision,
      motivos_revision: motivos,
      observaciones: observaciones,
      confianza: confianza
    };
  }

  function extractBase64(dataUrl) {
    var commaIndex = dataUrl.indexOf(',');
    return commaIndex !== -1 ? dataUrl.slice(commaIndex + 1) : dataUrl;
  }

  function compressImageFile(file, maxDimension, quality) {
    if (!file) {
      return Promise.reject(new Error('No se proporcionó un archivo de imagen válido.'));
    }
    if (typeof FileReader === 'undefined' || typeof Image === 'undefined' || typeof document === 'undefined') {
      return Promise.reject(new Error('compressImageFile solo está disponible en un entorno de navegador.'));
    }

    var maxDim = (typeof maxDimension === 'number' && maxDimension > 0) ? maxDimension : 1600;
    var jpegQuality = (typeof quality === 'number' && quality > 0 && quality <= 1) ? quality : 0.85;

    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () {
        reject(new Error('No se pudo leer el archivo de imagen seleccionado.'));
      };
      reader.onload = function (event) {
        var originalDataUrl = event && event.target ? String(event.target.result || '') : '';
        if (!originalDataUrl) {
          reject(new Error('El archivo de imagen está vacío o corrupto.'));
          return;
        }

        var img = new Image();
        img.onerror = function () {
          reject(new Error('El formato de imagen no pudo decodificarse. Usa un archivo JPG o PNG válido.'));
        };
        img.onload = function () {
          var width = img.naturalWidth || img.width;
          var height = img.naturalHeight || img.height;

          if (!width || !height) {
            reject(new Error('No se pudieron obtener las dimensiones de la imagen.'));
            return;
          }

          var needsResize = width > maxDim || height > maxDim;
          var isSmallPng = !needsResize && file.type === 'image/png' && (typeof file.size === 'number' && file.size <= MAX_UNCOMPRESSED_PNG_BYTES);

          if (isSmallPng) {
            resolve({
              base64: extractBase64(originalDataUrl),
              mimeType: 'image/png',
              dataUrl: originalDataUrl
            });
            return;
          }

          var targetWidth = width;
          var targetHeight = height;
          if (needsResize) {
            var scale = maxDim / Math.max(width, height);
            targetWidth = Math.max(1, Math.round(width * scale));
            targetHeight = Math.max(1, Math.round(height * scale));
          }

          try {
            var canvas = document.createElement('canvas');
            canvas.width = targetWidth;
            canvas.height = targetHeight;
            var ctx = canvas.getContext('2d');
            if (!ctx) {
              reject(new Error('No se pudo inicializar el lienzo para procesar la imagen.'));
              return;
            }
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, targetWidth, targetHeight);
            ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

            var dataUrl = canvas.toDataURL('image/jpeg', jpegQuality);
            resolve({
              base64: extractBase64(dataUrl),
              mimeType: 'image/jpeg',
              dataUrl: dataUrl
            });
          } catch (err) {
            reject(new Error('Error al comprimir la imagen: ' + (err && err.message ? err.message : 'desconocido')));
          }
        };
        img.src = originalDataUrl;
      };
      reader.readAsDataURL(file);
    });
  }

  function stripCodeFences(text) {
    var cleaned = toStr(text).trim();
    if (cleaned.slice(0, 3) === '```') {
      cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    }
    return cleaned;
  }

  function formatGeminiHttpError(status, detail, model) {
    var suffix = detail ? (' Detalle: ' + detail) : '';
    if (status === 400) {
      return 'Solicitud inválida (400): verifica la imagen o los parámetros enviados.' + suffix;
    }
    if (status === 401 || status === 403) {
      return 'API Key inválida o sin permisos (' + status + '). Verifica tu clave de Gemini.' + suffix;
    }
    if (status === 404) {
      return 'El modelo "' + model + '" no está disponible (404). Revisa el nombre del modelo configurado.' + suffix;
    }
    if (status === 429) {
      return 'Límite de cuota o solicitudes excedido (429). Espera unos segundos e intenta nuevamente.' + suffix;
    }
    if (status >= 500) {
      return 'Error temporal del servicio de Gemini (' + status + '). Intenta de nuevo en unos momentos.' + suffix;
    }
    return 'Error HTTP ' + status + ' al consultar Gemini.' + suffix;
  }

  function analyzeLabelImage(file, options) {
    var opts = (options && typeof options === 'object') ? options : {};
    var apiKey = toStr(opts.apiKey).trim();
    var model = toStr(opts.model).trim() || DEFAULT_MODEL;
    var maxDimension = opts.maxDimension !== undefined ? opts.maxDimension : 1600;
    var quality = opts.quality !== undefined ? opts.quality : 0.85;

    if (!file) {
      return Promise.reject(new Error('Selecciona o toma una foto de la etiqueta antes de analizar.'));
    }
    if (!apiKey) {
      return Promise.reject(new Error('Falta la API Key de Gemini. Configúrala antes de escanear.'));
    }
    if (typeof fetch !== 'function') {
      return Promise.reject(new Error('El entorno actual no soporta fetch para consultar la API de Gemini.'));
    }

    var endpoint = ENDPOINT_BASE + encodeURIComponent(model) + ':generateContent';

    return compressImageFile(file, maxDimension, quality).then(function (compressed) {
      var payload = {
        contents: [
          {
            parts: [
              { text: OCR_PROMPT },
              {
                inline_data: {
                  mime_type: compressed.mimeType,
                  data: compressed.base64
                }
              }
            ]
          }
        ],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
          responseSchema: RESPONSE_SCHEMA
        }
      };

      return fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(payload)
      }).then(function (response) {
        return response.text().then(function (rawBody) {
          var parsedBody = null;
          if (rawBody) {
            try {
              parsedBody = JSON.parse(rawBody);
            } catch (ignoreErr) {
              parsedBody = null;
            }
          }

          if (!response.ok) {
            var detail = (parsedBody && parsedBody.error && parsedBody.error.message)
              ? String(parsedBody.error.message)
              : '';
            throw new Error(formatGeminiHttpError(response.status, detail, model));
          }

          if (!parsedBody) {
            throw new Error('La respuesta de Gemini no contiene JSON válido.');
          }

          if (parsedBody.promptFeedback && parsedBody.promptFeedback.blockReason) {
            throw new Error('Gemini bloqueó el análisis de la imagen (' + parsedBody.promptFeedback.blockReason + ').');
          }

          var candidate = parsedBody.candidates && parsedBody.candidates[0];
          var text = candidate && candidate.content && candidate.content.parts && candidate.content.parts[0]
            ? candidate.content.parts[0].text
            : '';

          if (!text) {
            var finishReason = candidate && candidate.finishReason ? candidate.finishReason : 'sin texto';
            throw new Error('Gemini no devolvió datos de lectura OCR (' + finishReason + ').');
          }

          var cleanedJson = stripCodeFences(text);
          var ocrResult;
          try {
            ocrResult = JSON.parse(cleanedJson);
          } catch (parseErr) {
            throw new Error('No se pudo interpretar la respuesta JSON devuelta por Gemini.');
          }

          return validateAndNormalizeResult(ocrResult);
        });
      });
    });
  }

  var TabletOCR = {
    DEFAULT_MODEL: DEFAULT_MODEL,
    MODELS: MODELS,
    OCR_PROMPT: OCR_PROMPT,
    RESPONSE_SCHEMA: RESPONSE_SCHEMA,
    isValidLuhn: isValidLuhn,
    validateAndNormalizeResult: validateAndNormalizeResult,
    compressImageFile: compressImageFile,
    analyzeLabelImage: analyzeLabelImage
  };

  if (root) {
    root.TabletOCR = TabletOCR;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = TabletOCR;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
