(function (root) {
  'use strict';

  var DEFAULT_MODEL = 'gemini-3.5-flash-lite';
  var FALLBACK_MODELS = [
    'gemini-3.5-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.7-flash',
    'gemini-3.8-flash'
  ];
  var GEMINI_TIMEOUT_MS = 45000;
  var FALLBACK_RETRY_DELAY_MS = 150;
  var lastWorkingModel = null;
  var TESSERACT_CDN_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
  var tesseractScriptPromise = null;
  var tesseractWorkerPromise = null;

  var MODELS = {
    GHIA: 'GHIA Vector 4G LTE',
    ZUUM: 'ZUUM NOVUS TAB'
  };

  var ENDPOINT_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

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
    '   - imei_2: "" si solo hay un IMEI (si aparece un segundo IMEI, devuélvelo en imei_2)',
    '   - sn_codigo: valor de Código:',
    '3. Pantalla de configuración Android (ej. ZUUM NOVUS TAB) con "Modelo" / "Número de serie" o "Marca: ZUUM" / "IMEI (ranura de SIM 1)" / "IMEI (ranura de SIM 2)":',
    '   - etiqueta_color: "pantalla"',
    '   - modelo: "ZUUM NOVUS TAB" (salvo que indique claramente GHIA)',
    '   - imei_1: valor de IMEI (ranura de SIM 1) o IMEI1',
    '   - imei_2: valor de IMEI (ranura de SIM 2) o IMEI2',
    '   - sn_codigo: valor de Número de serie',
    '   - Si la foto solo muestra una parte de los datos, devuelve los visibles y deja "" en los faltantes marcando requiere_revision: true.',
    '4. Si el color de la etiqueta o el modelo no se pueden determinar con certeza:',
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

  var OCR_PROMPT_DUAL_ZUUM = [
    'Eres un sistema experto de OCR para el inventario móvil de tablets.',
    'Vas a analizar DOS fotografías de la pantalla de configuración ("Acerca del dispositivo") de la MISMA tablet ZUUM NOVUS TAB.',
    'Las fotos pueden venir en CUALQUIER ORDEN:',
    '- Una foto muestra "Modelo" (ej. NOVUS TAB) y "Número de serie" (corresponde a sn_codigo).',
    '- La otra foto muestra "Marca" (ej. ZUUM), "IMEI (ranura de SIM 1)" (corresponde a imei_1) e "IMEI (ranura de SIM 2)" (corresponde a imei_2).',
    '',
    'Combina la información visible en AMBAS fotos y devuelve un único objeto JSON:',
    '- etiqueta_color: "pantalla"',
    '- modelo: "ZUUM NOVUS TAB" (solo cambia a "GHIA Vector 4G LTE" si la pantalla muestra claramente GHIA/Vector).',
    '- imei_1: valor de "IMEI (ranura de SIM 1)" (sin espacios ni guiones, 15 dígitos numéricos).',
    '- imei_2: valor de "IMEI (ranura de SIM 2)" (sin espacios ni guiones, 15 dígitos numéricos).',
    '- sn_codigo: valor de "Número de serie" (conservando ceros a la izquierda).',
    '',
    'Reglas estrictas:',
    '- Devuelve TODOS los campos como texto plano (strings), nunca como números.',
    '- Conserva exactamente todos los ceros a la izquierda (en imei_1, imei_2 y sn_codigo).',
    '- NUNCA inventes, supongas ni autocompletes dígitos o caracteres ilegibles.',
    '- Si ambas fotos son de la misma pantalla y falta alguno de los 3 datos (imei_1, imei_2 o sn_codigo), deja el faltante en "" y marca requiere_revision: true explicándolo en motivos_revision y observaciones.',
    '- Presta especial atención a muaré de pantalla LCD, reflejos, polvo, sombras, desenfoque o confusiones 0/O y 1/I/l. Si algún carácter es ambiguo, marca requiere_revision: true, agrega el motivo en motivos_revision y descríbelo en observaciones.',
    '- Verifica que imei_1 e imei_2 tengan exactamente 15 dígitos numéricos y sean distintos entre sí. Si no cumplen, marca requiere_revision: true y explícalo.',
    '- Si los 3 datos son completamente nítidos, completos y sin ambigüedad, usa requiere_revision: false, motivos_revision: [], observaciones: "" y confianza: "alta".',
    '',
    'Responde exclusivamente con un objeto JSON válido que cumpla el esquema solicitado.'
  ].join('\n');

  var RESPONSE_SCHEMA = {
    type: 'OBJECT',
    properties: {
      etiqueta_color: {
        type: 'STRING',
        enum: ['blanca', 'negra', 'pantalla', 'desconocida'],
        description: 'Origen identificado: blanca (etiqueta GHIA), negra (etiqueta ZUUM), pantalla (foto de pantalla Android ZUUM/tablets) o desconocida.'
      },
      modelo: {
        type: 'STRING',
        enum: ['GHIA Vector 4G LTE', 'ZUUM NOVUS TAB', 'DESCONOCIDO'],
        description: 'Modelo exacto de la tablet según la etiqueta o pantalla, o "DESCONOCIDO" si no puede determinarse con certeza.'
      },
      imei_1: {
        type: 'STRING',
        description: 'IMEI principal (IMEI1 / IMEI / IMEI ranura de SIM 1) como string puro sin espacios ni guiones, conservando ceros a la izquierda.'
      },
      imei_2: {
        type: 'STRING',
        description: 'Segundo IMEI (IMEI2 / IMEI ranura de SIM 2) para GHIA o ZUUM con 2 SIM/pantalla como string puro sin espacios ni guiones. Cadena vacía solo si la etiqueta negra tiene un único IMEI.'
      },
      sn_codigo: {
        type: 'STRING',
        description: 'Valor de S/N: (etiqueta blanca GHIA), Código: (etiqueta negra ZUUM) o Número de serie (pantalla Android), conservando ceros a la izquierda.'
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
    if (val === 'pantalla' || val === 'screen' || val === 'dos_fotos' || val === 'dos fotos') {
      return 'pantalla';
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
    if (etiquetaColor === 'negra' || etiquetaColor === 'pantalla') {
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

  function validateAndNormalizeResult(raw, options) {
    var src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    var opts = (options && typeof options === 'object') ? options : {};
    var isDualZuum = opts.mode === 'zuum_dual';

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
    if (etiquetaColor === 'desconocida' && isDualZuum) {
      etiquetaColor = 'pantalla';
    } else if (etiquetaColor === 'desconocida') {
      addLocalReason('Color de etiqueta desconocido');
    }

    var modelo = normalizeModel(src.modelo, etiquetaColor);
    if (modelo !== MODELS.GHIA && modelo !== MODELS.ZUUM) {
      modelo = isDualZuum ? MODELS.ZUUM : '';
      if (!modelo) {
        addLocalReason('Modelo no identificado con certeza');
      }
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

    var imei2Info = inspectImei(src.imei_2, 'IMEI 2', addLocalReason);
    var imei2 = imei2Info.value;
    var requiresImei2 = (
      modelo === MODELS.GHIA ||
      (modelo === MODELS.ZUUM && (etiquetaColor === 'pantalla' || opts.requireImei2 === true || isDualZuum))
    );
    if (imei2Info.empty && requiresImei2) {
      addLocalReason(
        modelo === MODELS.ZUUM
          ? 'IMEI 2 faltante en pantalla ZUUM'
          : 'IMEI 2 faltante en etiqueta GHIA'
      );
    }

    if (imei1 !== '' && imei2 !== '' && imei1 === imei2) {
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

    var maxDim = (typeof maxDimension === 'number' && maxDimension > 0) ? maxDimension : 1280;
    var jpegQuality = (typeof quality === 'number' && quality > 0 && quality <= 1) ? quality : 0.80;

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

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function buildGenerationConfig(model) {
    var modelName = toStr(model).trim();
    var config = {
      temperature: 0,
      maxOutputTokens: 1024,
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA
    };
    if (/^gemini-3/i.test(modelName)) {
      config.thinkingConfig = { thinkingLevel: 'low' };
    } else if (/^gemini-2\.5/i.test(modelName)) {
      config.thinkingConfig = { thinkingBudget: 0 };
    }
    return config;
  }

  function buildModelList(primaryModel) {
    var list = [];
    var seen = Object.create(null);
    var preferred = [];
    if (lastWorkingModel) {
      preferred.push(lastWorkingModel);
    }
    preferred.push(toStr(primaryModel).trim() || DEFAULT_MODEL);
    var candidates = preferred.concat(FALLBACK_MODELS);
    for (var i = 0; i < candidates.length; i += 1) {
      var m = candidates[i];
      if (m && !seen[m]) {
        seen[m] = true;
        list.push(m);
      }
    }
    return list;
  }

  function callSingleGeminiModel(compressedOrList, apiKey, model, callOpts) {
    var opts = (callOpts && typeof callOpts === 'object') ? callOpts : {};
    var images = Array.isArray(compressedOrList) ? compressedOrList.filter(Boolean) : [compressedOrList];
    var isDualZuum = opts.mode === 'zuum_dual' || images.length > 1;
    var promptText = isDualZuum ? OCR_PROMPT_DUAL_ZUUM : OCR_PROMPT;
    var parts = [{ text: promptText }];
    for (var i = 0; i < images.length; i += 1) {
      if (images.length > 1) {
        parts.push({ text: 'Foto ' + (i + 1) + ' de ' + images.length + ':' });
      }
      parts.push({
        inline_data: {
          mime_type: images[i].mimeType,
          data: images[i].base64
        }
      });
    }

    var endpoint = ENDPOINT_BASE + encodeURIComponent(model) + ':generateContent';
    var payload = {
      contents: [
        {
          parts: parts
        }
      ],
      generationConfig: buildGenerationConfig(model)
    };

    var controller = (typeof AbortController === 'function') ? new AbortController() : null;
    var timeoutId = null;
    if (controller) {
      timeoutId = setTimeout(function () {
        controller.abort();
      }, GEMINI_TIMEOUT_MS);
    }

    var fetchOptions = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(payload)
    };
    if (controller) {
      fetchOptions.signal = controller.signal;
    }

    return fetch(endpoint, fetchOptions).then(function (response) {
      if (timeoutId !== null) clearTimeout(timeoutId);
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
          var httpErr = new Error(formatGeminiHttpError(response.status, detail, model));
          httpErr.httpStatus = response.status;
          httpErr.retryable = (response.status === 503 || response.status === 429 || response.status === 404);
          throw httpErr;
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

        lastWorkingModel = model;
        var validated = validateAndNormalizeResult(ocrResult, {
          mode: isDualZuum ? 'zuum_dual' : 'single',
          requireImei2: isDualZuum
        });
        validated.ocr_engine = 'gemini:' + model;
        return validated;
      });
    }, function (networkErr) {
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (networkErr && networkErr.name === 'AbortError') {
        var timeoutErr = new Error('Tiempo de espera agotado (' + (GEMINI_TIMEOUT_MS / 1000) + 's) en el modelo "' + model + '".');
        timeoutErr.isTimeout = true;
        timeoutErr.retryable = true;
        throw timeoutErr;
      }
      throw networkErr;
    });
  }

  function callGeminiWithFallback(compressedOrList, apiKey, primaryModel, callOpts) {
    var models = buildModelList(primaryModel);
    var lastError = null;
    var attemptErrors = [];
    var has429 = false;

    function buildSummaryError() {
      var summary = attemptErrors.length > 0 ? ('Intentos: ' + attemptErrors.join(', ')) : '';
      var prefix;
      if (has429) {
        prefix = 'Cuota de Gemini agotada (429). Espera 1 minuto o usa una API Key distinta por celular.';
      } else if (lastError && lastError.message) {
        prefix = lastError.message;
      } else {
        prefix = 'Todos los modelos de Gemini fallaron temporalmente.';
      }
      var finalErr = new Error(summary ? (prefix + ' ' + summary) : prefix);
      finalErr.httpStatus = has429 ? 429 : (lastError && lastError.httpStatus ? lastError.httpStatus : undefined);
      finalErr.attempts = attemptErrors.slice();
      return finalErr;
    }

    function tryIndex(index) {
      if (index >= models.length) {
        return Promise.reject(buildSummaryError());
      }
      var currentModel = models[index];
      return callSingleGeminiModel(compressedOrList, apiKey, currentModel, callOpts).catch(function (err) {
        lastError = err;
        var codeLabel = (err && err.httpStatus)
          ? String(err.httpStatus)
          : ((err && err.isTimeout) ? 'timeout' : 'red');
        attemptErrors.push(currentModel + ' (' + codeLabel + ')');
        if (err && err.httpStatus === 429) {
          has429 = true;
        }
        if (lastWorkingModel === currentModel) {
          lastWorkingModel = null;
        }
        var isFatalClientError = err && (err.httpStatus === 400 || err.httpStatus === 401 || err.httpStatus === 403);
        if (isFatalClientError) {
          throw err;
        }
        var shouldRetry = err && (err.retryable === true || err.isTimeout === true || err.httpStatus === 503 || err.httpStatus === 429 || err.httpStatus === 404);
        if (shouldRetry && index + 1 < models.length) {
          return sleep(FALLBACK_RETRY_DELAY_MS).then(function () {
            return tryIndex(index + 1);
          });
        }
        throw buildSummaryError();
      });
    }

    return tryIndex(0);
  }

  function loadTesseract() {
    if (root && root.Tesseract) {
      return Promise.resolve(root.Tesseract);
    }
    if (typeof document === 'undefined') {
      return Promise.reject(new Error('OCR local no disponible fuera del navegador.'));
    }
    if (!tesseractScriptPromise) {
      tesseractScriptPromise = new Promise(function (resolve, reject) {
        var script = document.createElement('script');
        script.src = TESSERACT_CDN_URL;
        script.async = true;
        script.onload = function () {
          if (root && root.Tesseract) {
            resolve(root.Tesseract);
          } else {
            tesseractScriptPromise = null;
            reject(new Error('No se pudo inicializar Tesseract.js tras cargarlo.'));
          }
        };
        script.onerror = function () {
          tesseractScriptPromise = null;
          reject(new Error('No se pudo descargar el motor de OCR local (verifica tu conexión a internet).'));
        };
        document.head.appendChild(script);
      });
    }
    return tesseractScriptPromise;
  }

  function getTesseractWorker() {
    if (!tesseractWorkerPromise) {
      tesseractWorkerPromise = loadTesseract().then(function (Tesseract) {
        return Tesseract.createWorker('eng');
      }).catch(function (err) {
        tesseractWorkerPromise = null;
        throw err;
      });
    }
    return tesseractWorkerPromise;
  }

  function preprocessForLocalOcr(file, maxDimension, options) {
    var opts = (options && typeof options === 'object') ? options : {};
    var skipDarkInvert = opts.skipDarkInvert === true;
    var limit = (typeof maxDimension === 'number' && maxDimension > 0) ? maxDimension : 1600;
    return new Promise(function (resolve, reject) {
      if (typeof FileReader === 'undefined' || typeof Image === 'undefined' || typeof document === 'undefined') {
        reject(new Error('El preprocesamiento de OCR local requiere un navegador.'));
        return;
      }
      var reader = new FileReader();
      reader.onerror = function () {
        reject(new Error('No se pudo leer la imagen para OCR local.'));
      };
      reader.onload = function (ev) {
        var img = new Image();
        img.onerror = function () {
          reject(new Error('No se pudo decodificar la imagen para OCR local.'));
        };
        img.onload = function () {
          var w = img.naturalWidth || img.width;
          var h = img.naturalHeight || img.height;
          if (w > limit || h > limit) {
            var scale = Math.min(limit / w, limit / h);
            w = Math.max(1, Math.round(w * scale));
            h = Math.max(1, Math.round(h * scale));
          }
          var canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          var ctx = canvas.getContext('2d');
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);

          var imageData = ctx.getImageData(0, 0, w, h);
          var data = imageData.data;
          var totalLum = 0;
          var pixelCount = data.length / 4;
          for (var i = 0; i < data.length; i += 4) {
            totalLum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          }
          var avgLum = pixelCount > 0 ? (totalLum / pixelCount) : 255;
          var isDarkLabel = skipDarkInvert ? false : (avgLum < 115);

          // Encontrar rango mínimo/máximo para estirar contraste
          var minG = 255;
          var maxG = 0;
          for (var j = 0; j < data.length; j += 4) {
            var g = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
            if (isDarkLabel) g = 255 - g;
            if (g < minG) minG = g;
            if (g > maxG) maxG = g;
          }
          var span = Math.max(20, maxG - minG);

          for (var k = 0; k < data.length; k += 4) {
            var gray = 0.299 * data[k] + 0.587 * data[k + 1] + 0.114 * data[k + 2];
            if (isDarkLabel) gray = 255 - gray;
            // Contraste alto centrado
            var stretched = ((gray - minG) / span) * 255;
            var enhanced = stretched < 145 ? Math.max(0, stretched * 0.65) : Math.min(255, 165 + (stretched - 145) * 0.9);
            data[k] = enhanced;
            data[k + 1] = enhanced;
            data[k + 2] = enhanced;
            data[k + 3] = 255;
          }
          ctx.putImageData(imageData, 0, 0);

          resolve({
            dataUrl: canvas.toDataURL('image/png'),
            isDarkLabel: isDarkLabel
          });
        };
        img.src = ev.target.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function extractImeiCandidates(text) {
    var result = [];
    var seen = Object.create(null);
    var cleaned = toStr(text).replace(/[|]/g, '1');
    var regex = /\b\d[\d\s-]{13,20}\d\b/g;
    var match;
    while ((match = regex.exec(cleaned)) !== null) {
      var digits = match[0].replace(/[\s-]/g, '');
      if (digits.length === 15 && !seen[digits]) {
        seen[digits] = true;
        result.push(digits);
      }
    }
    // Priorizar los que cumplen algoritmo de Luhn
    result.sort(function (a, b) {
      var la = isValidLuhn(a) ? 0 : 1;
      var lb = isValidLuhn(b) ? 0 : 1;
      return la - lb;
    });
    return result;
  }

  function extractLabeledValue(text, pattern) {
    var match = toStr(text).match(pattern);
    if (!match || !match[1]) return '';
    return match[1].replace(/[\s-]+$/g, '').trim();
  }

  function parseLocalOcrText(rawText, isDarkLabel, options) {
    var opts = (options && typeof options === 'object') ? options : {};
    var text = toStr(rawText);
    var hasScreenCue = opts.mode === 'zuum_dual' ||
      /N[ÚU]MERO\s+DE\s+SERIE|RANURA\s+DE\s+SIM|MARCA\s*[\r\n:]+\s*ZUUM|NOVUS\s*TAB/i.test(text);
    var hasZuumCue = hasScreenCue || /NOVUS|ZUUM|C[ÓO0]DIGO/i.test(text);
    var hasGhiaCue = /GHIA|VECTOR|IMEI\s*2|S\s*\/\s*N/i.test(text);

    var isScreen = hasScreenCue && !/GHIA|VECTOR/i.test(text);
    var isZuum;
    if (isScreen || (hasZuumCue && !hasGhiaCue)) {
      isZuum = true;
    } else if (hasGhiaCue && !hasZuumCue) {
      isZuum = false;
    } else if (isDarkLabel === true && !hasGhiaCue) {
      isZuum = true;
    } else {
      isZuum = false;
    }

    var etiquetaColor = isScreen ? 'pantalla' : (isZuum ? 'negra' : 'blanca');
    var modelo = isZuum ? MODELS.ZUUM : MODELS.GHIA;

    var imei1Raw = '';
    var imei2Raw = '';
    var imei1SimLabel = text.match(/IMEI\s*\(?\s*ranura\s+de\s+SIM\s*1\s*\)?\s*[\r\n:#-]*\s*([\d\s-]{14,22})/i);
    var imei2SimLabel = text.match(/IMEI\s*\(?\s*ranura\s+de\s+SIM\s*2\s*\)?\s*[\r\n:#-]*\s*([\d\s-]{14,22})/i);
    var imei1Label = text.match(/IMEI\s*1\s*[:#-]?\s*([\d\s-]{14,22})/i);
    var imei2Label = text.match(/IMEI\s*2\s*[:#-]?\s*([\d\s-]{14,22})/i);
    var imeiSingleLabel = text.match(/IMEI\s*[:#-]?\s*([\d\s-]{14,22})/i);

    if (imei1SimLabel && imei1SimLabel[1]) {
      var ds1 = imei1SimLabel[1].replace(/[\s-]/g, '');
      if (ds1.length >= 15) imei1Raw = ds1.slice(0, 15);
    } else if (imei1Label && imei1Label[1]) {
      var d1 = imei1Label[1].replace(/[\s-]/g, '');
      if (d1.length >= 15) imei1Raw = d1.slice(0, 15);
    }

    if (imei2SimLabel && imei2SimLabel[1]) {
      var ds2 = imei2SimLabel[1].replace(/[\s-]/g, '');
      if (ds2.length >= 15) imei2Raw = ds2.slice(0, 15);
    } else if (imei2Label && imei2Label[1]) {
      var d2 = imei2Label[1].replace(/[\s-]/g, '');
      if (d2.length >= 15) imei2Raw = d2.slice(0, 15);
    }

    if (!imei1Raw && imeiSingleLabel && imeiSingleLabel[1]) {
      var ds = imeiSingleLabel[1].replace(/[\s-]/g, '');
      if (ds.length >= 15) imei1Raw = ds.slice(0, 15);
    }

    var candidates = extractImeiCandidates(text);
    if (!imei1Raw || (!isValidLuhn(imei1Raw) && candidates.length > 0 && isValidLuhn(candidates[0]))) {
      if (candidates.length > 0) imei1Raw = candidates[0];
    }
    var shouldLookForImei2 = isScreen || !isZuum || candidates.length > 1;
    if (shouldLookForImei2 && (!imei2Raw || (!isValidLuhn(imei2Raw) && candidates.length > 1))) {
      for (var c = 0; c < candidates.length; c += 1) {
        if (candidates[c] !== imei1Raw) {
          imei2Raw = candidates[c];
          break;
        }
      }
    }

    var snCodigo = '';
    if (isScreen) {
      snCodigo = extractLabeledValue(text, /N[ÚU]MERO\s+DE\s+SERIE\s*[\r\n:#-]*\s*([A-Z0-9-]{4,24})/i);
    }
    if (!snCodigo && isZuum) {
      snCodigo = extractLabeledValue(text, /C[ÓO0]DIGO\s*[:#-]?\s*([A-Z0-9-]{4,24})/i);
      if (!snCodigo) {
        snCodigo = extractLabeledValue(text, /N[ÚU]MERO\s+DE\s+SERIE\s*[\r\n:#-]*\s*([A-Z0-9-]{4,24})/i);
      }
      if (!snCodigo) {
        snCodigo = extractLabeledValue(text, /S\s*\/?\s*N\s*[:#-]?\s*([A-Z0-9-]{4,24})/i);
      }
    } else if (!snCodigo) {
      snCodigo = extractLabeledValue(text, /S\s*\/?\s*N\s*[:#-]?\s*([A-Z0-9-]{4,24})/i);
      if (!snCodigo) {
        snCodigo = extractLabeledValue(text, /N[ÚU]MERO\s+DE\s+SERIE\s*[\r\n:#-]*\s*([A-Z0-9-]{4,24})/i);
      }
      if (!snCodigo) {
        snCodigo = extractLabeledValue(text, /C[ÓO0]DIGO\s*[:#-]?\s*([A-Z0-9-]{4,24})/i);
      }
    }

    var note = 'Lectura con OCR local (verificar dígitos)';
    var normalized = validateAndNormalizeResult({
      etiqueta_color: etiquetaColor,
      modelo: modelo,
      imei_1: imei1Raw,
      imei_2: imei2Raw,
      sn_codigo: snCodigo,
      requiere_revision: true,
      motivos_revision: [note],
      observaciones: note,
      confianza: 'media'
    }, {
      mode: isScreen ? 'zuum_dual' : 'single',
      requireImei2: isScreen
    });
    return normalized;
  }

  function appendObservationNote(result, note) {
    if (!result || !note) return result;
    var base = toStr(result.observaciones).trim();
    if (base.toLowerCase().indexOf(note.toLowerCase()) === -1) {
      result.observaciones = base ? (base + '; ' + note) : note;
    }
    return result;
  }

  function analyzeLabelImageLocal(file, options) {
    var opts = (options && typeof options === 'object') ? options : {};
    var maxDimension = opts.maxDimension !== undefined ? opts.maxDimension : 1600;
    if (!file) {
      return Promise.reject(new Error('Selecciona o toma una foto de la etiqueta antes de analizar.'));
    }
    return preprocessForLocalOcr(file, maxDimension).then(function (prep) {
      return getTesseractWorker().then(function (worker) {
        return worker.recognize(prep.dataUrl).then(function (res) {
          var rawText = (res && res.data && res.data.text) ? res.data.text : '';
          var parsedLocal = parseLocalOcrText(rawText, prep.isDarkLabel);
          parsedLocal.ocr_engine = 'local';
          return parsedLocal;
        });
      });
    });
  }

  function analyzeLabelImagesLocal(files, options) {
    var opts = (options && typeof options === 'object') ? options : {};
    var fileList = (Array.isArray(files) ? files : [files]).filter(Boolean);
    var maxDimension = opts.maxDimension !== undefined ? opts.maxDimension : 1600;
    var mode = opts.mode || (fileList.length > 1 ? 'zuum_dual' : 'single');
    var skipDarkInvert = mode === 'zuum_dual' || fileList.length > 1;

    if (fileList.length === 0) {
      return Promise.reject(new Error('Selecciona o toma al menos una foto antes de analizar.'));
    }

    return getTesseractWorker().then(function (worker) {
      var texts = [];
      var anyDark = false;
      var chain = Promise.resolve();
      fileList.forEach(function (file) {
        chain = chain.then(function () {
          return preprocessForLocalOcr(file, maxDimension, { skipDarkInvert: skipDarkInvert }).then(function (prep) {
            if (prep.isDarkLabel) anyDark = true;
            return worker.recognize(prep.dataUrl).then(function (res) {
              var t = (res && res.data && res.data.text) ? String(res.data.text) : '';
              texts.push(t);
            });
          });
        });
      });
      return chain.then(function () {
        var combined = texts.join('\n---\n');
        var parsedLocal = parseLocalOcrText(combined, anyDark, { mode: mode });
        parsedLocal.ocr_engine = 'local';
        return parsedLocal;
      });
    });
  }

  function analyzeLabelImages(files, options) {
    var opts = (options && typeof options === 'object') ? options : {};
    var fileList = (Array.isArray(files) ? files : [files]).filter(Boolean);
    var apiKey = toStr(opts.apiKey).trim();
    var model = toStr(opts.model).trim() || DEFAULT_MODEL;
    var engine = toStr(opts.engine).trim().toLowerCase() || 'auto';
    var mode = opts.mode || (fileList.length > 1 ? 'zuum_dual' : 'single');
    var maxDimension = opts.maxDimension !== undefined ? opts.maxDimension : 1280;
    var quality = opts.quality !== undefined ? opts.quality : (fileList.length > 1 ? 0.82 : 0.80);
    var callOpts = { mode: mode };

    if (fileList.length === 0) {
      return Promise.reject(new Error('Selecciona o toma al menos una foto antes de analizar.'));
    }

    if (engine === 'local') {
      return analyzeLabelImagesLocal(fileList, { maxDimension: Math.max(maxDimension, 1600), mode: mode });
    }

    if (engine === 'gemini') {
      if (!apiKey) {
        return Promise.reject(new Error('Falta la API Key de Gemini. Configúrala o cambia el motor a Automático/Local.'));
      }
      if (typeof fetch !== 'function') {
        return Promise.reject(new Error('El entorno actual no soporta fetch para consultar la API de Gemini.'));
      }
      return Promise.all(fileList.map(function (f) {
        return compressImageFile(f, maxDimension, quality);
      })).then(function (compressedList) {
        return callGeminiWithFallback(compressedList, apiKey, model, callOpts);
      });
    }

    // Modo 'auto': intenta Gemini con cascada de modelos y cae a OCR local si hay 503/429/red o falta API Key
    if (!apiKey || typeof fetch !== 'function') {
      return analyzeLabelImagesLocal(fileList, { maxDimension: Math.max(maxDimension, 1600), mode: mode }).then(function (res) {
        return appendObservationNote(res, 'Sin API Key de Gemini: se usó OCR local');
      });
    }

    return Promise.all(fileList.map(function (f) {
      return compressImageFile(f, maxDimension, quality);
    })).then(function (compressedList) {
      return callGeminiWithFallback(compressedList, apiKey, model, callOpts).catch(function (geminiErr) {
        var isFatalClientError = geminiErr && (geminiErr.httpStatus === 400 || geminiErr.httpStatus === 401 || geminiErr.httpStatus === 403);
        if (isFatalClientError) {
          throw geminiErr;
        }
        return analyzeLabelImagesLocal(fileList, { maxDimension: Math.max(maxDimension, 1600), mode: mode }).then(function (localRes) {
          var reason;
          if (geminiErr && geminiErr.httpStatus === 429) {
            reason = 'Cuota Gemini agotada (429)';
          } else if (geminiErr && geminiErr.httpStatus) {
            reason = 'Gemini devolvió ' + geminiErr.httpStatus + ' (saturado)';
          } else {
            reason = 'Gemini no disponible';
          }
          var attemptsInfo = (geminiErr && Array.isArray(geminiErr.attempts) && geminiErr.attempts.length > 0)
            ? (' [' + geminiErr.attempts.join(', ') + ']')
            : '';
          return appendObservationNote(localRes, reason + attemptsInfo + ': se usó OCR local');
        });
      });
    });
  }

  function analyzeLabelImage(file, options) {
    if (!file) {
      return Promise.reject(new Error('Selecciona o toma una foto de la etiqueta antes de analizar.'));
    }
    return analyzeLabelImages([file], options);
  }

  var TabletOCR = {
    DEFAULT_MODEL: DEFAULT_MODEL,
    FALLBACK_MODELS: FALLBACK_MODELS,
    MODELS: MODELS,
    OCR_PROMPT: OCR_PROMPT,
    OCR_PROMPT_DUAL_ZUUM: OCR_PROMPT_DUAL_ZUUM,
    RESPONSE_SCHEMA: RESPONSE_SCHEMA,
    isValidLuhn: isValidLuhn,
    validateAndNormalizeResult: validateAndNormalizeResult,
    compressImageFile: compressImageFile,
    buildGenerationConfig: buildGenerationConfig,
    parseLocalOcrText: parseLocalOcrText,
    analyzeLabelImageLocal: analyzeLabelImageLocal,
    analyzeLabelImagesLocal: analyzeLabelImagesLocal,
    analyzeLabelImages: analyzeLabelImages,
    analyzeLabelImage: analyzeLabelImage
  };

  if (root) {
    root.TabletOCR = TabletOCR;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = TabletOCR;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
