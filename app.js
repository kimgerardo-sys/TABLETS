(() => {
  "use strict";

  const TARGET_TOTAL = 502;
  const MODEL_GHIA = "GHIA Vector 4G LTE";
  const MODEL_ZUUM = "ZUUM NOVUS TAB";
  const DEFAULT_NEXT_LABEL = 3;
  const DEFAULT_LOTE = "Lote 1";
  const DEFAULT_RESET_STATE = "Pendiente";

  const STORAGE_KEY_CONFIG = "tablets502_config_v1";
  const STORAGE_KEY_CACHE = "tablets502_sheet_cache_v1";

  function getOcrConcurrency() {
    return config.ocrEngine === "local" ? 1 : 2;
  }

  function getDefaultModel() {
    if (window.TabletOCR && typeof window.TabletOCR.DEFAULT_MODEL === "string" && window.TabletOCR.DEFAULT_MODEL.trim()) {
      return window.TabletOCR.DEFAULT_MODEL.trim();
    }
    return "gemini-3.5-flash-lite";
  }

  // ---- Utilidades seguras ----

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function isValidLuhn(value) {
    const str = String(value ?? "").trim();
    if (window.TabletOCR && typeof window.TabletOCR.isValidLuhn === "function") {
      try {
        return Boolean(window.TabletOCR.isValidLuhn(str));
      } catch (_) {
        // Fallback local si la implementación externa lanza error
      }
    }
    if (!/^\d{15}$/.test(str)) return false;
    let sum = 0;
    for (let i = 0; i < str.length; i++) {
      let digit = str.charCodeAt(str.length - 1 - i) - 48;
      if (i % 2 === 1) {
        digit *= 2;
        if (digit > 9) digit -= 9;
      }
      sum += digit;
    }
    return sum % 10 === 0;
  }

  function normalizeModel(rawModel) {
    const text = String(rawModel ?? "").trim().toUpperCase();
    if (text.includes("ZUUM") || text.includes("NOVUS")) {
      return MODEL_ZUUM;
    }
    return MODEL_GHIA;
  }

  function clampLabelNumber(value, fallback = DEFAULT_NEXT_LABEL) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    const intVal = Math.trunc(num);
    if (intVal < 1) return 1;
    if (intVal > TARGET_TOTAL) return TARGET_TOTAL;
    return intVal;
  }

  function parseLabelNumber(value) {
    const str = String(value ?? "").trim();
    if (!/^\d+$/.test(str)) return null;
    const num = parseInt(str, 10);
    if (!Number.isInteger(num) || num < 1 || num > TARGET_TOTAL) return null;
    return num;
  }

  function formatRelativeTime(isoString) {
    if (!isoString) return "Sin sincronizar";
    try {
      const dt = new Date(isoString);
      if (Number.isNaN(dt.getTime())) return "Sin sincronizar";
      const hh = String(dt.getHours()).padStart(2, "0");
      const mm = String(dt.getMinutes()).padStart(2, "0");
      return `Sincronizado ${hh}:${mm}`;
    } catch (_) {
      return "Sincronizado";
    }
  }

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function saveJson(key, data) {
    try {
      localStorage.setItem(key, JSON.stringify(data));
    } catch (_) {
      // Ignorar si el almacenamiento está lleno o bloqueado
    }
  }

  function generateId() {
    return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  // ---- Estado global ----

  const savedConfig = loadJson(STORAGE_KEY_CONFIG, {});
  const config = {
    webAppUrl: typeof savedConfig.webAppUrl === "string" ? savedConfig.webAppUrl : "",
    apiKey: typeof savedConfig.apiKey === "string" ? savedConfig.apiKey : "",
    ocrEngine: (savedConfig.ocrEngine === "local" || savedConfig.ocrEngine === "gemini" || savedConfig.ocrEngine === "auto") ? savedConfig.ocrEngine : "auto",
    model: typeof savedConfig.model === "string" && savedConfig.model.trim() ? savedConfig.model.trim() : getDefaultModel(),
    defaultResetState: savedConfig.defaultResetState === "Completado" ? "Completado" : DEFAULT_RESET_STATE,
    captureMode: savedConfig.captureMode === "dual_zuum" ? "dual_zuum" : "single",
    cajaLote: typeof savedConfig.cajaLote === "string" && savedConfig.cajaLote.trim() ? savedConfig.cajaLote : DEFAULT_LOTE,
    nextLabel: clampLabelNumber(savedConfig.nextLabel, DEFAULT_NEXT_LABEL),
  };

  const savedCache = loadJson(STORAGE_KEY_CACHE, {});
  const sheetCache = {
    sheetName: typeof savedCache.sheetName === "string" ? savedCache.sheetName : "Inventario",
    totalRegistros: Number.isFinite(Number(savedCache.totalRegistros)) ? Number(savedCache.totalRegistros) : 0,
    ultimoNumeroEtiqueta: Number.isFinite(Number(savedCache.ultimoNumeroEtiqueta)) ? Number(savedCache.ultimoNumeroEtiqueta) : 0,
    siguienteNumeroEtiqueta: clampLabelNumber(savedCache.siguienteNumeroEtiqueta, config.nextLabel),
    syncedAt: typeof savedCache.syncedAt === "string" ? savedCache.syncedAt : null,
    existentes: {
      imei1: Array.isArray(savedCache.existentes?.imei1) ? savedCache.existentes.imei1.map((x) => String(x).trim()).filter(Boolean) : [],
      imei2: Array.isArray(savedCache.existentes?.imei2) ? savedCache.existentes.imei2.map((x) => String(x).trim()).filter(Boolean) : [],
      snCodigo: Array.isArray(savedCache.existentes?.snCodigo) ? savedCache.existentes.snCodigo.map((x) => String(x).trim()).filter(Boolean) : [],
      etiquetas: Array.isArray(savedCache.existentes?.etiquetas) ? savedCache.existentes.etiquetas.map(Number).filter(Number.isInteger) : [],
    },
  };

  let cards = [];
  let evaluations = new Map(); // cardId -> evaluation object
  let ocrQueue = [];
  let activeOcrCount = 0;
  let ocrBatchTotal = 0;
  let ocrBatchDone = 0;
  let isSyncing = false;
  let isSending = false;
  let toastTimer = null;
  let confirmResolver = null;
  let stagedDualPhoto = null; // { file, previewUrl }
  let pendingCardPhotoTarget = null; // { cardId, slotIndex }
  let zoomState = { cardId: null, photoIndex: 0 };

  // ---- Referencias DOM ----

  const el = {
    syncMeta: document.getElementById("sync-meta"),
    progressText: document.getElementById("progress-text"),
    progressFill: document.getElementById("progress-fill"),
    globalProgressbar: document.getElementById("global-progressbar"),
    btnToggleSettings: document.getElementById("btn-toggle-settings"),
    settingsPanel: document.getElementById("settings-panel"),
    btnSync: document.getElementById("btn-sync"),
    syncIcon: document.getElementById("sync-icon"),
    btnSyncLabel: document.getElementById("btn-sync-label"),

    cfgWebAppUrl: document.getElementById("cfg-webapp-url"),
    cfgApiKey: document.getElementById("cfg-api-key"),
    btnToggleKey: document.getElementById("btn-toggle-key"),
    cfgOcrEngine: document.getElementById("cfg-ocr-engine"),
    cfgModel: document.getElementById("cfg-model"),
    cfgDefaultReset: document.getElementById("cfg-default-reset"),
    btnShareConfig: document.getElementById("btn-share-config"),

    configWarning: document.getElementById("config-warning"),
    configWarningText: document.getElementById("config-warning-text"),
    btnOpenSettingsFromWarning: document.getElementById("btn-open-settings-from-warning"),

    batchLote: document.getElementById("batch-lote"),
    btnApplyLote: document.getElementById("btn-apply-lote"),
    batchStartLabel: document.getElementById("batch-start-label"),
    btnRenumber: document.getElementById("btn-renumber"),

    btnModeSingle: document.getElementById("btn-mode-single"),
    btnModeDual: document.getElementById("btn-mode-dual"),
    singleCaptureBox: document.getElementById("single-capture-box"),
    dualCaptureBox: document.getElementById("dual-capture-box"),
    dualSlot1: document.getElementById("dual-slot-1"),
    dualSlot1Img: document.getElementById("dual-slot-1-img"),
    btnClearDualSlot1: document.getElementById("btn-clear-dual-slot1"),
    dualSlot2: document.getElementById("dual-slot-2"),
    dualCameraLabel: document.getElementById("dual-camera-label"),
    dualCameraInput: document.getElementById("dual-camera-input"),
    dualGalleryInput: document.getElementById("dual-gallery-input"),
    cardPhotoInput: document.getElementById("card-photo-input"),

    cameraInput: document.getElementById("camera-input"),
    galleryInput: document.getElementById("gallery-input"),
    btnAddManual: document.getElementById("btn-add-manual"),
    btnClearQueue: document.getElementById("btn-clear-queue"),

    ocrProgress: document.getElementById("ocr-progress"),
    ocrProgressText: document.getElementById("ocr-progress-text"),
    ocrProgressFill: document.getElementById("ocr-progress-fill"),

    sendResultPanel: document.getElementById("send-result-panel"),
    sendResultTitle: document.getElementById("send-result-title"),
    sendResultStats: document.getElementById("send-result-stats"),
    sendResultDetails: document.getElementById("send-result-details"),
    btnCloseResult: document.getElementById("btn-close-result"),

    queueHeader: document.getElementById("queue-header"),
    queueCount: document.getElementById("queue-count"),
    emptyState: document.getElementById("empty-state"),
    cardsList: document.getElementById("cards-list"),

    sumReady: document.getElementById("sum-ready"),
    sumReview: document.getElementById("sum-review"),
    sumDup: document.getElementById("sum-dup"),
    btnSendBatch: document.getElementById("btn-send-batch"),

    zoomModal: document.getElementById("zoom-modal"),
    zoomModalTitle: document.getElementById("zoom-modal-title"),
    zoomModalSubtitle: document.getElementById("zoom-modal-subtitle"),
    zoomPhotoTabs: document.getElementById("zoom-photo-tabs"),
    zoomStage: document.getElementById("zoom-stage"),
    zoomImage: document.getElementById("zoom-image"),
    btnZoomToggle: document.getElementById("btn-zoom-toggle"),
    btnCloseZoom: document.getElementById("btn-close-zoom"),

    confirmModal: document.getElementById("confirm-modal"),
    confirmTitle: document.getElementById("confirm-title"),
    confirmMessage: document.getElementById("confirm-message"),
    confirmList: document.getElementById("confirm-list"),
    btnConfirmCancel: document.getElementById("btn-confirm-cancel"),
    btnConfirmOk: document.getElementById("btn-confirm-ok"),

    toast: document.getElementById("toast"),
  };

  // ---- Persistencia ----

  function persistConfig() {
    saveJson(STORAGE_KEY_CONFIG, config);
    updateConfigWarning();
    updateBottomBar();
  }

  function persistCache() {
    saveJson(STORAGE_KEY_CACHE, sheetCache);
    updateHeaderProgress();
  }

  // ---- Feedback visual ----

  function showToast(message, type = "info", duration = 3200) {
    if (toastTimer) clearTimeout(toastTimer);
    el.toast.textContent = message;
    el.toast.className = "toast";
    if (type === "success") el.toast.classList.add("is-success");
    else if (type === "warning") el.toast.classList.add("is-warning");
    else if (type === "error") el.toast.classList.add("is-error");
    el.toast.hidden = false;
    toastTimer = setTimeout(() => {
      el.toast.hidden = true;
    }, duration);
  }

  function setSettingsOpen(open) {
    el.settingsPanel.hidden = !open;
    el.btnToggleSettings.setAttribute("aria-expanded", String(open));
  }

  function updateConfigWarning() {
    const missing = [];
    if (!config.webAppUrl.trim()) missing.push("Web App URL");
    if (config.ocrEngine === "gemini" && !config.apiKey.trim()) missing.push("Gemini API Key");
    if (missing.length > 0 && el.settingsPanel.hidden) {
      el.configWarningText.textContent = `Falta configurar: ${missing.join(" y ")}.`;
      el.configWarning.hidden = false;
    } else {
      el.configWarning.hidden = true;
    }
  }

  function updateHeaderProgress() {
    const total = Math.max(0, Number(sheetCache.totalRegistros) || 0);
    const pct = Math.min(100, (total / TARGET_TOTAL) * 100);
    el.progressText.textContent = `${total} / ${TARGET_TOTAL}`;
    el.progressFill.style.width = `${pct.toFixed(1)}%`;
    el.globalProgressbar.setAttribute("aria-valuenow", String(Math.min(TARGET_TOTAL, total)));
    el.syncMeta.textContent = sheetCache.syncedAt
      ? `${formatRelativeTime(sheetCache.syncedAt)} · ${sheetCache.sheetName}`
      : "Sin sincronizar";
  }

  function updateOcrProgressUI() {
    if (ocrBatchTotal === 0 || (activeOcrCount === 0 && ocrQueue.length === 0)) {
      el.ocrProgress.hidden = true;
      return;
    }
    const current = Math.min(ocrBatchTotal, ocrBatchDone + (activeOcrCount > 0 ? 1 : 0));
    const pct = Math.min(100, (ocrBatchDone / ocrBatchTotal) * 100);
    el.ocrProgressText.textContent = `Analizando ${current} de ${ocrBatchTotal}...`;
    el.ocrProgressFill.style.width = `${pct.toFixed(1)}%`;
    el.ocrProgress.hidden = false;
  }

  // ---- Evaluación en tiempo real y detección de duplicados ----

  function buildSheetSets() {
    const imeis = new Set();
    for (const v of sheetCache.existentes.imei1) {
      const s = String(v ?? "").trim();
      if (s) imeis.add(s);
    }
    for (const v of sheetCache.existentes.imei2) {
      const s = String(v ?? "").trim();
      if (s) imeis.add(s);
    }
    const sns = new Set();
    for (const v of sheetCache.existentes.snCodigo) {
      const s = String(v ?? "").trim().toUpperCase();
      if (s) sns.add(s);
    }
    const labels = new Set();
    for (const v of sheetCache.existentes.etiquetas) {
      const n = Number(v);
      if (Number.isInteger(n) && n >= 1) labels.add(n);
    }
    return { imeis, sns, labels };
  }

  function addToMapSet(map, key, value) {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
  }

  function cardHasFiles(card) {
    return Array.isArray(card.files) && card.files.some(Boolean);
  }

  function cardRequiresImei2(card) {
    if (card.modelo === MODEL_GHIA) return true;
    const fileCount = Array.isArray(card.files) ? card.files.filter(Boolean).length : 0;
    return card.photoMode === "dual" || card.etiqueta_color === "pantalla" || fileCount >= 2;
  }

  function revokeCardUrls(card) {
    if (!card || !Array.isArray(card.previewUrls)) return;
    for (const url of card.previewUrls) {
      if (url) {
        try {
          URL.revokeObjectURL(url);
        } catch (_) {}
      }
    }
  }

  function evaluateAllCards() {
    const sheet = buildSheetSets();
    const batchImeis = new Map();
    const batchSns = new Map();
    const batchLabels = new Map();

    for (const card of cards) {
      const imei1 = String(card.imei_1 ?? "").trim();
      const imei2 = String(card.imei_2 ?? "").trim();
      const sn = String(card.sn_codigo ?? "").trim().toUpperCase();
      const labelNum = parseLabelNumber(card.no_etiqueta);

      if (imei1) addToMapSet(batchImeis, imei1, card.id);
      if (imei2) addToMapSet(batchImeis, imei2, card.id);
      if (sn) addToMapSet(batchSns, sn, card.id);
      if (labelNum !== null) addToMapSet(batchLabels, labelNum, card.id);
    }

    const nextEvaluations = new Map();

    for (const card of cards) {
      const needsImei2 = cardRequiresImei2(card);
      const imei1 = String(card.imei_1 ?? "").trim();
      const imei2 = String(card.imei_2 ?? "").trim();
      const sn = String(card.sn_codigo ?? "").trim().toUpperCase();
      const labelNum = parseLabelNumber(card.no_etiqueta);

      const alerts = [];
      const fieldState = {
        no_etiqueta: "",
        imei_1: "",
        imei_2: "",
        sn_codigo: "",
      };

      let hasDuplicate = false;
      let hasError = false;
      let hasReview = false;
      let hasOcrMotivos = false;

      if (card.ocrStatus === "queued") {
        alerts.push({ level: "info", text: "En espera de análisis OCR..." });
      } else if (card.ocrStatus === "analyzing") {
        alerts.push({ level: "info", text: "Analizando etiqueta con Gemini..." });
      } else {
        if (card.ocrStatus === "error") {
          hasError = true;
          alerts.push({ level: "danger", text: `Error OCR: ${card.ocrError || "No se pudo leer la imagen."}` });
        }

        if (card.serverStatus === "error") {
          hasError = true;
          alerts.push({ level: "danger", text: `Error servidor: ${card.serverMessage || "No se pudo guardar."}` });
        } else if (card.serverStatus === "omitted") {
          hasReview = true;
          alerts.push({ level: "danger", text: `Omitida por servidor: ${card.serverMessage || "Posible duplicado."}` });
        }

        // No. Etiqueta
        if (labelNum === null) {
          hasError = true;
          fieldState.no_etiqueta = "invalid";
          alerts.push({ level: "danger", text: `No. Etiqueta debe ser un entero entre 1 y ${TARGET_TOTAL}.` });
        } else {
          if (sheet.labels.has(labelNum)) {
            hasDuplicate = true;
            fieldState.no_etiqueta = "invalid";
            alerts.push({ level: "danger", text: `Duplicado: No. Etiqueta #${labelNum} ya existe en la hoja.` });
          }
          const sameLabel = batchLabels.get(labelNum);
          if (sameLabel && sameLabel.size > 1) {
            hasDuplicate = true;
            fieldState.no_etiqueta = "invalid";
            alerts.push({ level: "danger", text: `Duplicado: No. Etiqueta #${labelNum} repetida en este lote.` });
          }
        }

        // IMEI 1
        if (!imei1) {
          hasReview = true;
          if (!fieldState.imei_1) fieldState.imei_1 = "warning";
          alerts.push({ level: "warning", text: "Falta IMEI 1." });
        } else {
          if (!/^\d{15}$/.test(imei1)) {
            hasReview = true;
            fieldState.imei_1 = "warning";
            alerts.push({ level: "warning", text: `IMEI 1 debe tener 15 dígitos (tiene ${imei1.length}).` });
          } else if (!isValidLuhn(imei1)) {
            hasReview = true;
            fieldState.imei_1 = "warning";
            alerts.push({ level: "warning", text: "IMEI 1 no pasa validación Luhn." });
          }

          if (sheet.imeis.has(imei1)) {
            hasDuplicate = true;
            fieldState.imei_1 = "invalid";
            alerts.push({ level: "danger", text: `Duplicado: IMEI 1 ya existe en la hoja.` });
          }
          const sameImei1 = batchImeis.get(imei1);
          if ((sameImei1 && sameImei1.size > 1) || (imei2 && imei1 === imei2)) {
            hasDuplicate = true;
            fieldState.imei_1 = "invalid";
            alerts.push({
              level: "danger",
              text: imei2 && imei1 === imei2
                ? "Duplicado: IMEI 1 es igual a IMEI 2."
                : "Duplicado: IMEI 1 repetido en este lote.",
            });
          }
        }

        // IMEI 2 (siempre se valida si tiene valor; obligatorio en GHIA y en ZUUM pantalla/2 fotos)
        if (!imei2) {
          if (needsImei2) {
            hasReview = true;
            if (!fieldState.imei_2) fieldState.imei_2 = "warning";
            alerts.push({
              level: "warning",
              text: card.modelo === MODEL_ZUUM
                ? "Falta IMEI 2 (requerido en pantalla ZUUM NOVUS TAB)."
                : "Falta IMEI 2 (requerido en GHIA Vector 4G LTE).",
            });
          }
        } else {
          if (!/^\d{15}$/.test(imei2)) {
            hasReview = true;
            fieldState.imei_2 = "warning";
            alerts.push({ level: "warning", text: `IMEI 2 debe tener 15 dígitos (tiene ${imei2.length}).` });
          } else if (!isValidLuhn(imei2)) {
            hasReview = true;
            fieldState.imei_2 = "warning";
            alerts.push({ level: "warning", text: "IMEI 2 no pasa validación Luhn." });
          }

          if (sheet.imeis.has(imei2)) {
            hasDuplicate = true;
            fieldState.imei_2 = "invalid";
            alerts.push({ level: "danger", text: "Duplicado: IMEI 2 ya existe en la hoja." });
          }
          const sameImei2 = batchImeis.get(imei2);
          if ((sameImei2 && sameImei2.size > 1) || (imei1 && imei1 === imei2)) {
            hasDuplicate = true;
            fieldState.imei_2 = "invalid";
            alerts.push({
              level: "danger",
              text: imei1 && imei1 === imei2
                ? "Duplicado: IMEI 2 es igual a IMEI 1."
                : "Duplicado: IMEI 2 repetido en este lote.",
            });
          }
        }

        // S/N-CODIGO
        if (!sn) {
          hasReview = true;
          if (!fieldState.sn_codigo) fieldState.sn_codigo = "warning";
          alerts.push({ level: "warning", text: "Falta S/N-CODIGO." });
        } else {
          if (sheet.sns.has(sn)) {
            hasDuplicate = true;
            fieldState.sn_codigo = "invalid";
            alerts.push({ level: "danger", text: "Duplicado: S/N-CODIGO ya existe en la hoja." });
          }
          const sameSn = batchSns.get(sn);
          if (sameSn && sameSn.size > 1) {
            hasDuplicate = true;
            fieldState.sn_codigo = "invalid";
            alerts.push({ level: "danger", text: "Duplicado: S/N-CODIGO repetido en este lote." });
          }
        }

        // Motivos OCR
        if (Array.isArray(card.ocrMotivos) && card.ocrMotivos.length > 0 && !card.ocrDismissed) {
          hasReview = true;
          hasOcrMotivos = true;
          for (const motivo of card.ocrMotivos) {
            alerts.push({ level: "warning", text: `OCR: ${motivo}` });
          }
        }
      }

      let status = "ready";
      let statusLabel = "Lista";
      if (card.ocrStatus === "queued" || card.ocrStatus === "analyzing") {
        status = "analyzing";
        statusLabel = "Analizando...";
      } else if (hasDuplicate) {
        status = "duplicate";
        statusLabel = "Duplicado";
      } else if (hasError) {
        status = "error";
        statusLabel = "Error";
      } else if (hasReview) {
        status = "review";
        statusLabel = "Revisión";
      }

      const sendable = status === "ready" || status === "review";

      nextEvaluations.set(card.id, {
        status,
        statusLabel,
        alerts,
        fieldState,
        hasDuplicate,
        hasError,
        hasReview,
        hasOcrMotivos,
        sendable,
      });
    }

    evaluations = nextEvaluations;
  }

  function getSummaryCounts() {
    let ready = 0;
    let review = 0;
    let duplicates = 0;
    let errors = 0;
    let analyzing = 0;
    let sendable = 0;

    for (const card of cards) {
      const ev = evaluations.get(card.id);
      if (!ev) continue;
      if (ev.status === "ready") ready++;
      else if (ev.status === "review") review++;
      else if (ev.status === "duplicate") duplicates++;
      else if (ev.status === "error") errors++;
      else if (ev.status === "analyzing") analyzing++;
      if (ev.sendable) sendable++;
    }

    return { ready, review, duplicates, errors, analyzing, sendable };
  }

  function updateBottomBar() {
    const counts = getSummaryCounts();
    el.sumReady.textContent = `${counts.ready} ${counts.ready === 1 ? "lista" : "listas"}`;
    el.sumReview.textContent = `${counts.review} revisión`;
    const redCount = counts.duplicates + counts.errors;
    if (counts.errors > 0 && counts.duplicates > 0) {
      el.sumDup.textContent = `${counts.duplicates} dup · ${counts.errors} err`;
    } else if (counts.errors > 0 && counts.duplicates === 0) {
      el.sumDup.textContent = `${counts.errors} ${counts.errors === 1 ? "error" : "errores"}`;
    } else {
      el.sumDup.textContent = `${redCount} ${redCount === 1 ? "duplicado" : "duplicados"}`;
    }

    const hasUrl = Boolean(config.webAppUrl.trim());
    el.btnSendBatch.disabled = isSending || !hasUrl || counts.sendable === 0;
    el.btnSendBatch.textContent = isSending
      ? "Enviando lote..."
      : counts.sendable > 0
        ? `Enviar lote (${counts.sendable}) a Sheets`
        : "Enviar lote a Sheets";
  }

  // ---- Renderizado de tarjetas ----

  function renderStatusBadgeHtml(ev) {
    if (ev.status === "analyzing") {
      return `<span class="status-badge analyzing"><span class="mini-spinner" aria-hidden="true"></span>${escapeHtml(ev.statusLabel)}</span>`;
    }
    return `<span class="status-badge ${escapeHtml(ev.status)}"><span class="badge-dot" aria-hidden="true"></span>${escapeHtml(ev.statusLabel)}</span>`;
  }

  function renderAlertsHtml(ev) {
    let html = "";
    for (const alert of ev.alerts) {
      html += `<div class="alert-chip is-${escapeHtml(alert.level)}">${escapeHtml(alert.text)}</div>`;
    }
    if (ev.hasOcrMotivos) {
      html += `<button type="button" class="btn-dismiss-ocr" data-action="dismiss-ocr">Ya revisé esta etiqueta</button>`;
    }
    return html;
  }

  function renderCardThumbsHtml(card) {
    const urls = Array.isArray(card.previewUrls) ? card.previewUrls.filter(Boolean) : [];
    const labelText = escapeHtml(card.no_etiqueta || "?");
    if (urls.length === 0) {
      return `<div class="thumb-placeholder">Sin foto</div>`;
    }
    const showBadges = urls.length > 1 || card.photoMode === "dual";
    let html = `<div class="card-thumbs">`;
    urls.forEach((url, idx) => {
      const badge = showBadges ? `<span class="thumb-badge">${idx + 1}</span>` : "";
      html += `<button type="button" class="thumb-btn" data-action="zoom" data-photo-index="${idx}" aria-label="Ampliar foto ${idx + 1} de etiqueta ${labelText}">
                 <img src="${escapeHtml(url)}" alt="Miniatura ${idx + 1} etiqueta ${labelText}">${badge}
               </button>`;
    });
    if (urls.length === 1 && (card.modelo === MODEL_ZUUM || card.photoMode === "dual")) {
      html += `<button type="button" class="thumb-add-btn" data-action="add-photo2" aria-label="Agregar segunda foto a etiqueta ${labelText}">+ Foto 2</button>`;
    }
    html += `</div>`;
    return html;
  }

  function renderCardPhotoActionsHtml(card) {
    const urls = Array.isArray(card.previewUrls) ? card.previewUrls.filter(Boolean) : [];
    if (urls.length >= 2) {
      return `<button type="button" class="btn-photo-chip" data-action="replace-photo1">Cambiar F1</button>
              <button type="button" class="btn-photo-chip" data-action="replace-photo2">Cambiar F2</button>`;
    }
    if (urls.length === 1) {
      return `<button type="button" class="btn-photo-chip" data-action="replace-photo1">Cambiar foto</button>
              <button type="button" class="btn-photo-chip" data-action="add-photo2">+ Foto 2</button>`;
    }
    return "";
  }

  function createCardElement(card) {
    const ev = evaluations.get(card.id) || {
      status: "review",
      statusLabel: "Revisión",
      alerts: [],
      fieldState: {},
      hasOcrMotivos: false,
    };
    const article = document.createElement("article");
    article.className = `tablet-card status-${ev.status}`;
    article.dataset.cardId = card.id;

    const thumbHtml = renderCardThumbsHtml(card);

    const originText = card.etiqueta_color === "pantalla"
      ? "Pantalla ZUUM"
      : card.etiqueta_color
        ? `Etiqueta ${card.etiqueta_color}`
        : "";
    const colorTag = originText
      ? `<span class="card-meta-tag">${escapeHtml(originText)}</span>`
      : "";
    const confTag = card.ocrConfianza
      ? `<span class="card-meta-tag">Conf.: ${escapeHtml(card.ocrConfianza)}</span>`
      : "";
    const engineTag = renderEngineTagHtml(card.ocrEngine);
    const photoActionsHtml = renderCardPhotoActionsHtml(card);

    const reanalyzeDisabled = !cardHasFiles(card) || card.ocrStatus === "analyzing" || card.ocrStatus === "queued";

    article.innerHTML = `
      <div class="card-top">
        ${thumbHtml}
        <div class="card-head-info">
          <div class="card-status-row" data-role="status-row">
            ${renderStatusBadgeHtml(ev)}
            ${engineTag}
            ${colorTag}
            ${confTag}
          </div>
          <div class="card-photo-actions" data-role="photo-actions"${photoActionsHtml ? "" : " hidden"}>
            ${photoActionsHtml}
          </div>
          <div class="card-alerts" data-role="alerts">
            ${renderAlertsHtml(ev)}
          </div>
        </div>
      </div>

      <div class="card-fields">
        <div class="field">
          <label for="f-etiqueta-${card.id}">No. Etiqueta</label>
          <input
            type="number"
            id="f-etiqueta-${card.id}"
            data-field="no_etiqueta"
            min="1"
            max="${TARGET_TOTAL}"
            step="1"
            inputmode="numeric"
            value="${escapeHtml(card.no_etiqueta)}">
        </div>

        <div class="field">
          <label for="f-modelo-${card.id}">Modelo</label>
          <select id="f-modelo-${card.id}" data-field="modelo">
            <option value="${MODEL_GHIA}"${card.modelo === MODEL_GHIA ? " selected" : ""}>${MODEL_GHIA}</option>
            <option value="${MODEL_ZUUM}"${card.modelo === MODEL_ZUUM ? " selected" : ""}>${MODEL_ZUUM}</option>
          </select>
        </div>

        <div class="field">
          <label for="f-lote-${card.id}">CAJA/LOTE</label>
          <input
            type="text"
            id="f-lote-${card.id}"
            data-field="caja_lote"
            list="lote-suggestions"
            placeholder="Ej. Lote 1"
            value="${escapeHtml(card.caja_lote)}">
        </div>

        <div class="field">
          <label for="f-reset-${card.id}">Estado Reset</label>
          <select id="f-reset-${card.id}" data-field="estado_reset">
            <option value="Pendiente"${card.estado_reset === "Pendiente" ? " selected" : ""}>Pendiente</option>
            <option value="Completado"${card.estado_reset === "Completado" ? " selected" : ""}>Completado</option>
          </select>
        </div>

        <div class="field">
          <label for="f-imei1-${card.id}">IMEI 1</label>
          <input
            type="text"
            id="f-imei1-${card.id}"
            class="mono"
            data-field="imei_1"
            inputmode="numeric"
            autocomplete="off"
            spellcheck="false"
            placeholder="15 dígitos"
            value="${escapeHtml(card.imei_1)}">
        </div>

        <div class="field" data-role="imei2-field">
          <label for="f-imei2-${card.id}">IMEI 2</label>
          <input
            type="text"
            id="f-imei2-${card.id}"
            class="mono"
            data-field="imei_2"
            inputmode="numeric"
            autocomplete="off"
            spellcheck="false"
            placeholder="15 dígitos"
            value="${escapeHtml(card.imei_2)}">
        </div>

        <div class="field">
          <label for="f-sn-${card.id}">S/N-CODIGO</label>
          <input
            type="text"
            id="f-sn-${card.id}"
            class="mono"
            data-field="sn_codigo"
            autocomplete="off"
            spellcheck="false"
            placeholder="Número de serie"
            value="${escapeHtml(card.sn_codigo)}">
        </div>

        <div class="field field-full">
          <label for="f-obs-${card.id}">Observaciones</label>
          <textarea
            id="f-obs-${card.id}"
            data-field="observaciones"
            rows="2"
            placeholder="Notas opcionales...">${escapeHtml(card.observaciones)}</textarea>
        </div>
      </div>

      <div class="card-actions">
        <button type="button" class="btn btn-secondary" data-action="reanalyze"${reanalyzeDisabled ? " disabled" : ""}>
          Re-analizar OCR
        </button>
        <button type="button" class="btn btn-danger" data-action="delete">
          Eliminar
        </button>
      </div>
    `;

    applyFieldValidationClasses(article, ev);
    return article;
  }

  function applyFieldValidationClasses(article, ev) {
    const fields = ["no_etiqueta", "imei_1", "imei_2", "sn_codigo"];
    for (const f of fields) {
      const input = article.querySelector(`[data-field="${f}"]`);
      if (!input) continue;
      input.classList.remove("input-invalid", "input-warning");
      if (ev.fieldState[f] === "invalid") input.classList.add("input-invalid");
      else if (ev.fieldState[f] === "warning") input.classList.add("input-warning");
    }
  }

  function syncCardMetaAndStatus(card) {
    const article = el.cardsList.querySelector(`[data-card-id="${CSS.escape(card.id)}"]`);
    if (!article) return;
    const ev = evaluations.get(card.id);
    if (!ev) return;

    article.className = `tablet-card status-${ev.status}`;

    const statusRow = article.querySelector('[data-role="status-row"]');
    if (statusRow) {
      const originText = card.etiqueta_color === "pantalla"
        ? "Pantalla ZUUM"
        : card.etiqueta_color
          ? `Etiqueta ${card.etiqueta_color}`
          : "";
      const colorTag = originText
        ? `<span class="card-meta-tag">${escapeHtml(originText)}</span>`
        : "";
      const confTag = card.ocrConfianza
        ? `<span class="card-meta-tag">Conf.: ${escapeHtml(card.ocrConfianza)}</span>`
        : "";
      const engineTag = renderEngineTagHtml(card.ocrEngine);
      statusRow.innerHTML = `${renderStatusBadgeHtml(ev)}${engineTag}${colorTag}${confTag}`;
    }

    const alertsEl = article.querySelector('[data-role="alerts"]');
    if (alertsEl) {
      alertsEl.innerHTML = renderAlertsHtml(ev);
    }

    const imei2Wrap = article.querySelector('[data-role="imei2-field"]');
    const imei2Input = article.querySelector('[data-field="imei_2"]');
    if (imei2Wrap && imei2Input) {
      imei2Wrap.hidden = false;
      imei2Input.disabled = false;
    }

    const photoActionsEl = article.querySelector('[data-role="photo-actions"]');
    if (photoActionsEl) {
      const html = renderCardPhotoActionsHtml(card);
      photoActionsEl.innerHTML = html;
      photoActionsEl.hidden = !html;
    }

    const reanalyzeBtn = article.querySelector('[data-action="reanalyze"]');
    if (reanalyzeBtn) {
      reanalyzeBtn.disabled = !cardHasFiles(card) || card.ocrStatus === "analyzing" || card.ocrStatus === "queued";
    }

    applyFieldValidationClasses(article, ev);
  }

  function syncCardInputsFromModel(card) {
    const article = el.cardsList.querySelector(`[data-card-id="${CSS.escape(card.id)}"]`);
    if (!article) return;
    const setVal = (field, value) => {
      const node = article.querySelector(`[data-field="${field}"]`);
      if (node && document.activeElement !== node) {
        node.value = value;
      }
    };
    setVal("no_etiqueta", String(card.no_etiqueta ?? ""));
    setVal("modelo", card.modelo);
    setVal("caja_lote", card.caja_lote);
    setVal("estado_reset", card.estado_reset);
    setVal("imei_1", card.imei_1);
    setVal("imei_2", card.imei_2);
    setVal("sn_codigo", card.sn_codigo);
    setVal("observaciones", card.observaciones);
    syncCardMetaAndStatus(card);
  }

  function refreshAllStatuses() {
    evaluateAllCards();
    for (const card of cards) {
      syncCardMetaAndStatus(card);
    }
    updateBottomBar();
  }

  function renderAllCards() {
    evaluateAllCards();
    el.cardsList.innerHTML = "";
    const fragment = document.createDocumentFragment();
    for (const card of cards) {
      fragment.appendChild(createCardElement(card));
    }
    el.cardsList.appendChild(fragment);

    const hasCards = cards.length > 0;
    el.emptyState.hidden = hasCards;
    el.queueHeader.hidden = !hasCards;
    el.btnClearQueue.hidden = !hasCards;
    el.queueCount.textContent = String(cards.length);
    updateBottomBar();
  }

  // ---- Gestión de números de etiqueta ----

  function getNextAvailableLabelForNewCard() {
    let highest = config.nextLabel - 1;
    for (const card of cards) {
      const n = parseLabelNumber(card.no_etiqueta);
      if (n !== null && n > highest) highest = n;
    }
    return Math.min(TARGET_TOTAL, Math.max(1, highest + 1));
  }

  function renumberQueue() {
    if (cards.length === 0) {
      showToast("No hay tarjetas en la cola para renumerar.", "warning");
      return;
    }
    const start = clampLabelNumber(el.batchStartLabel.value, config.nextLabel);
    config.nextLabel = start;
    el.batchStartLabel.value = String(start);
    persistConfig();

    let overflow = false;
    cards.forEach((card, idx) => {
      const nextNum = start + idx;
      if (nextNum > TARGET_TOTAL) {
        overflow = true;
        card.no_etiqueta = String(TARGET_TOTAL);
      } else {
        card.no_etiqueta = String(nextNum);
      }
      syncCardInputsFromModel(card);
    });

    refreshAllStatuses();
    if (overflow) {
      showToast(`Renumeradas desde #${start}. Algunas exceden 502; revísalas.`, "warning", 4000);
    } else {
      showToast(`Cola renumerada del #${start} al #${start + cards.length - 1}.`, "success");
    }
  }

  // ---- OCR con concurrencia = 2 ----

  function normalizeOcrOutput(raw, options) {
    if (window.TabletOCR && typeof window.TabletOCR.validateAndNormalizeResult === "function") {
      try {
        return window.TabletOCR.validateAndNormalizeResult(raw, options);
      } catch (_) {
        // Fallback abajo
      }
    }
    const obj = raw && typeof raw === "object" ? raw : {};
    const modelo = normalizeModel(obj.modelo);
    return {
      etiqueta_color: String(obj.etiqueta_color ?? "").trim(),
      modelo,
      imei_1: String(obj.imei_1 ?? "").trim(),
      imei_2: String(obj.imei_2 ?? "").trim(),
      sn_codigo: String(obj.sn_codigo ?? "").trim(),
      requiere_revision: Boolean(obj.requiere_revision),
      motivos_revision: Array.isArray(obj.motivos_revision) ? obj.motivos_revision.map(String) : [],
      observaciones: String(obj.observaciones ?? "").trim(),
      confianza: String(obj.confianza ?? "").trim(),
    };
  }

  function enqueueOcr(cardIds) {
    if (cardIds.length === 0) return;
    if (activeOcrCount === 0 && ocrQueue.length === 0) {
      ocrBatchTotal = 0;
      ocrBatchDone = 0;
    }
    for (const id of cardIds) {
      if (!ocrQueue.includes(id)) {
        ocrQueue.push(id);
        ocrBatchTotal++;
      }
    }
    updateOcrProgressUI();
    pumpOcrQueue();
  }

  function pumpOcrQueue() {
    const limit = getOcrConcurrency();
    while (activeOcrCount < limit && ocrQueue.length > 0) {
      const nextId = ocrQueue.shift();
      const card = cards.find((c) => c.id === nextId);
      if (!card || !cardHasFiles(card)) {
        ocrBatchDone++;
        continue;
      }
      processCardOcr(card);
    }
    updateOcrProgressUI();
  }

  async function processCardOcr(card) {
    activeOcrCount++;
    card.ocrStatus = "analyzing";
    card.ocrError = "";
    refreshAllStatuses();
    updateOcrProgressUI();

    try {
      const apiKey = config.apiKey.trim();
      const ocrEngine = config.ocrEngine || "auto";
      if (ocrEngine === "gemini" && !apiKey) {
        throw new Error("Falta configurar Gemini API Key.");
      }
      const validFiles = Array.isArray(card.files) ? card.files.filter(Boolean) : [];
      if (validFiles.length === 0) {
        throw new Error("No hay fotografías para analizar.");
      }
      if (!window.TabletOCR) {
        throw new Error("Módulo ocr.js no disponible.");
      }

      const model = (config.model || getDefaultModel()).trim();
      const useDual = validFiles.length >= 2 || card.photoMode === "dual";
      let raw;
      if (useDual && typeof window.TabletOCR.analyzeLabelImages === "function") {
        raw = await window.TabletOCR.analyzeLabelImages(validFiles, {
          apiKey,
          model,
          engine: ocrEngine,
          mode: "zuum_dual",
        });
      } else if (typeof window.TabletOCR.analyzeLabelImage === "function") {
        raw = await window.TabletOCR.analyzeLabelImage(validFiles[0], {
          apiKey,
          model,
          engine: ocrEngine,
        });
      } else {
        throw new Error("Módulo ocr.js no disponible.");
      }
      const norm = normalizeOcrOutput(raw, {
        mode: useDual ? "zuum_dual" : "single",
        requireImei2: useDual,
      });

      // Si el usuario ya borró la tarjeta mientras se analizaba, no hacer nada
      if (!cards.some((c) => c.id === card.id)) return;

      const modelo = useDual && (!norm.modelo || norm.modelo === MODEL_ZUUM)
        ? MODEL_ZUUM
        : normalizeModel(norm.modelo);
      card.etiqueta_color = String(norm.etiqueta_color ?? (useDual ? "pantalla" : "")).trim();
      card.modelo = modelo;
      card.imei_1 = String(norm.imei_1 ?? "").trim();
      card.imei_2 = String(norm.imei_2 ?? "").trim();
      card.sn_codigo = String(norm.sn_codigo ?? "").trim();
      card.observaciones = String(norm.observaciones ?? "").trim();
      card.ocrConfianza = String(norm.confianza ?? "").trim();
      card.ocrEngine = String((raw && raw.ocr_engine) || norm.ocr_engine || "").trim();

      const motivos = Array.isArray(norm.motivos_revision)
        ? norm.motivos_revision.map((m) => String(m ?? "").trim()).filter(Boolean)
        : [];
      if (norm.requiere_revision && motivos.length === 0) {
        motivos.push("El OCR indicó revisar esta etiqueta.");
      }
      card.ocrMotivos = motivos;
      card.ocrDismissed = false;
      card.ocrStatus = "done";
      card.ocrError = "";
      card.serverStatus = null;
      card.serverMessage = "";

      syncCardInputsFromModel(card);
    } catch (err) {
      if (!cards.some((c) => c.id === card.id)) return;
      card.ocrStatus = "error";
      card.ocrError = err && err.message ? String(err.message) : "Error desconocido al analizar imagen.";
    } finally {
      activeOcrCount--;
      ocrBatchDone++;
      refreshAllStatuses();
      updateOcrProgressUI();

      if (ocrQueue.length > 0) {
        pumpOcrQueue();
      } else if (activeOcrCount === 0) {
        const finished = ocrBatchTotal;
        ocrBatchTotal = 0;
        ocrBatchDone = 0;
        updateOcrProgressUI();
        if (finished > 0) {
          showToast(
            finished === 1 ? "Análisis OCR finalizado." : `Análisis OCR finalizado (${finished} fotos).`,
            "success",
            2800
          );
        }
      }
    }
  }

  function filterImageFiles(fileList) {
    return Array.from(fileList || []).filter(
      (f) => f && ((f.type && f.type.startsWith("image/")) || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name || ""))
    );
  }

  function createOcrCard(files, previewUrls, options = {}) {
    const missingKey = config.ocrEngine === "gemini" && !config.apiKey.trim();
    const photoMode = options.photoMode === "dual" ? "dual" : "single";
    const defaultModelo = options.modelo || (photoMode === "dual" ? MODEL_ZUUM : MODEL_GHIA);
    return {
      id: generateId(),
      files: files.slice(0, 2),
      previewUrls: previewUrls.slice(0, 2),
      photoMode,
      source: "ocr",
      ocrStatus: missingKey ? "error" : "queued",
      ocrError: missingKey ? "Falta configurar Gemini API Key." : "",
      ocrMotivos: [],
      ocrDismissed: false,
      ocrConfianza: "",
      ocrEngine: "",
      etiqueta_color: photoMode === "dual" ? "pantalla" : "",
      serverStatus: null,
      serverMessage: "",
      no_etiqueta: String(getNextAvailableLabelForNewCard()),
      modelo: defaultModelo,
      caja_lote: config.cajaLote || DEFAULT_LOTE,
      imei_1: "",
      imei_2: "",
      sn_codigo: "",
      estado_reset: config.defaultResetState || DEFAULT_RESET_STATE,
      observaciones: "",
    };
  }

  function setCaptureMode(mode) {
    const nextMode = mode === "dual_zuum" ? "dual_zuum" : "single";
    config.captureMode = nextMode;
    persistConfig();

    const isDual = nextMode === "dual_zuum";
    if (el.btnModeSingle) {
      el.btnModeSingle.classList.toggle("is-active", !isDual);
      el.btnModeSingle.setAttribute("aria-selected", String(!isDual));
    }
    if (el.btnModeDual) {
      el.btnModeDual.classList.toggle("is-active", isDual);
      el.btnModeDual.setAttribute("aria-selected", String(isDual));
    }
    if (el.singleCaptureBox) el.singleCaptureBox.hidden = isDual;
    if (el.dualCaptureBox) el.dualCaptureBox.hidden = !isDual;
    renderDualStagingUI();
  }

  function renderDualStagingUI() {
    if (!el.dualSlot1 || !el.dualSlot2 || !el.dualCameraLabel) return;
    const hasFirst = Boolean(stagedDualPhoto && stagedDualPhoto.file);
    el.dualSlot1.classList.toggle("is-filled", hasFirst);
    el.dualSlot1.classList.toggle("is-next", !hasFirst);
    el.dualSlot2.classList.toggle("is-next", hasFirst);

    const slot1Empty = el.dualSlot1.querySelector(".dual-slot-empty");
    if (slot1Empty) slot1Empty.hidden = hasFirst;

    if (el.dualSlot1Img) {
      if (hasFirst) {
        el.dualSlot1Img.src = stagedDualPhoto.previewUrl;
        el.dualSlot1Img.hidden = false;
      } else {
        el.dualSlot1Img.removeAttribute("src");
        el.dualSlot1Img.hidden = true;
      }
    }
    if (el.btnClearDualSlot1) {
      el.btnClearDualSlot1.hidden = !hasFirst;
    }
    el.dualCameraLabel.textContent = hasFirst ? "Tomar Foto 2 y analizar" : "Tomar Foto 1";
  }

  function clearStagedDualPhoto(revoke = true) {
    if (stagedDualPhoto && revoke && stagedDualPhoto.previewUrl) {
      try {
        URL.revokeObjectURL(stagedDualPhoto.previewUrl);
      } catch (_) {}
    }
    stagedDualPhoto = null;
    renderDualStagingUI();
  }

  function handleDualCameraFile(fileList) {
    const files = filterImageFiles(fileList);
    if (files.length === 0) return;

    const file = files[0];
    if (!stagedDualPhoto) {
      stagedDualPhoto = { file, previewUrl: URL.createObjectURL(file) };
      renderDualStagingUI();
      showToast("Foto 1 lista. Ahora toma la Foto 2 de la misma tablet ZUUM.", "info", 3200);
      return;
    }

    const first = stagedDualPhoto;
    stagedDualPhoto = null; // No revocar URL: se transfiere a la tarjeta
    renderDualStagingUI();

    const missingKey = config.ocrEngine === "gemini" && !config.apiKey.trim();
    const card = createOcrCard(
      [first.file, file],
      [first.previewUrl, URL.createObjectURL(file)],
      { photoMode: "dual", modelo: MODEL_ZUUM }
    );
    cards.push(card);
    renderAllCards();

    if (missingKey) {
      setSettingsOpen(true);
      showToast("Agrega tu Gemini API Key y pulsa \"Re-analizar OCR\".", "warning", 4500);
      return;
    }

    enqueueOcr([card.id]);
    const lastCardEl = el.cardsList.lastElementChild;
    if (lastCardEl && typeof lastCardEl.scrollIntoView === "function") {
      lastCardEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  function handleDualGalleryFiles(fileList) {
    const incoming = filterImageFiles(fileList);
    if (incoming.length === 0) return;

    const items = [];
    if (stagedDualPhoto) {
      items.push({ file: stagedDualPhoto.file, previewUrl: stagedDualPhoto.previewUrl });
      stagedDualPhoto = null;
    }
    for (const f of incoming) {
      items.push({ file: f, previewUrl: URL.createObjectURL(f) });
    }

    const missingKey = config.ocrEngine === "gemini" && !config.apiKey.trim();
    const newIds = [];
    let pairedCount = 0;

    for (let i = 0; i + 1 < items.length; i += 2) {
      const a = items[i];
      const b = items[i + 1];
      const card = createOcrCard(
        [a.file, b.file],
        [a.previewUrl, b.previewUrl],
        { photoMode: "dual", modelo: MODEL_ZUUM }
      );
      cards.push(card);
      newIds.push(card.id);
      pairedCount++;
    }

    const leftover = items.length % 2 === 1 ? items[items.length - 1] : null;
    if (leftover) {
      stagedDualPhoto = leftover;
    }
    renderDualStagingUI();
    renderAllCards();

    if (missingKey && newIds.length > 0) {
      setSettingsOpen(true);
      showToast("Agrega tu Gemini API Key y pulsa \"Re-analizar OCR\".", "warning", 4500);
      return;
    }

    if (newIds.length > 0) {
      enqueueOcr(newIds);
    }

    if (leftover && pairedCount > 0) {
      showToast(
        `${pairedCount} tablet(s) ZUUM en cola. Quedó 1 foto esperando su Foto 2.`,
        "info",
        4000
      );
    } else if (leftover) {
      showToast("Foto 1 lista. Toma o sube la Foto 2 de la misma tablet ZUUM.", "info", 3500);
    }
  }

  function handleCardPhotoSelected(fileList) {
    const target = pendingCardPhotoTarget;
    pendingCardPhotoTarget = null;
    if (!target) return;
    const files = filterImageFiles(fileList);
    if (files.length === 0) return;

    const card = cards.find((c) => c.id === target.cardId);
    if (!card) return;
    const file = files[0];
    const newUrl = URL.createObjectURL(file);

    if (!Array.isArray(card.files)) card.files = [];
    if (!Array.isArray(card.previewUrls)) card.previewUrls = [];

    const slot = target.slotIndex === 1 ? 1 : 0;
    if (card.previewUrls[slot]) {
      try {
        URL.revokeObjectURL(card.previewUrls[slot]);
      } catch (_) {}
    }
    card.files[slot] = file;
    card.previewUrls[slot] = newUrl;

    if (card.files.filter(Boolean).length >= 2) {
      card.photoMode = "dual";
      card.etiqueta_color = "pantalla";
      card.modelo = MODEL_ZUUM;
    }

    const missingKey = config.ocrEngine === "gemini" && !config.apiKey.trim();
    if (missingKey) {
      card.ocrStatus = "error";
      card.ocrError = "Falta configurar Gemini API Key.";
      renderAllCards();
      setSettingsOpen(true);
      showToast("Agrega tu Gemini API Key antes de analizar.", "warning", 4000);
      return;
    }

    card.ocrStatus = "queued";
    card.ocrError = "";
    card.ocrDismissed = false;
    renderAllCards();
    enqueueOcr([card.id]);
    showToast(slot === 1 ? "Foto 2 agregada. Re-analizando tablet..." : "Foto actualizada. Re-analizando...", "info", 2800);
  }

  function handleFilesSelected(fileList) {
    const files = filterImageFiles(fileList);
    if (files.length === 0) return;

    const missingKey = config.ocrEngine === "gemini" && !config.apiKey.trim();
    const newIds = [];
    for (const file of files) {
      const card = createOcrCard([file], [URL.createObjectURL(file)], {
        photoMode: "single",
        modelo: MODEL_GHIA,
      });
      cards.push(card);
      newIds.push(card.id);
    }

    renderAllCards();

    if (missingKey) {
      setSettingsOpen(true);
      showToast("Agrega tu Gemini API Key y pulsa \"Re-analizar OCR\".", "warning", 4500);
      return;
    }

    enqueueOcr(newIds);
    // Desplazar suavemente hacia la última tarjeta si solo se agregó 1 foto
    if (files.length === 1) {
      const lastCardEl = el.cardsList.lastElementChild;
      if (lastCardEl && typeof lastCardEl.scrollIntoView === "function") {
        lastCardEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }
  }

  function addManualCard() {
    const isDualMode = config.captureMode === "dual_zuum";
    const card = {
      id: generateId(),
      files: [],
      previewUrls: [],
      photoMode: isDualMode ? "dual" : "single",
      source: "manual",
      ocrStatus: "manual",
      ocrError: "",
      ocrMotivos: [],
      ocrDismissed: false,
      ocrConfianza: "",
      ocrEngine: "",
      etiqueta_color: isDualMode ? "pantalla" : "",
      serverStatus: null,
      serverMessage: "",
      no_etiqueta: String(getNextAvailableLabelForNewCard()),
      modelo: isDualMode ? MODEL_ZUUM : MODEL_GHIA,
      caja_lote: config.cajaLote || DEFAULT_LOTE,
      imei_1: "",
      imei_2: "",
      sn_codigo: "",
      estado_reset: config.defaultResetState || DEFAULT_RESET_STATE,
      observaciones: "",
    };
    cards.push(card);
    renderAllCards();
    const cardEl = el.cardsList.querySelector(`[data-card-id="${CSS.escape(card.id)}"]`);
    if (cardEl) {
      cardEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      const imeiInput = cardEl.querySelector('[data-field="imei_1"]');
      if (imeiInput) imeiInput.focus();
    }
  }

  function removeCard(cardId) {
    const idx = cards.findIndex((c) => c.id === cardId);
    if (idx === -1) return;
    const [removed] = cards.splice(idx, 1);
    revokeCardUrls(removed);
    ocrQueue = ocrQueue.filter((id) => id !== cardId);
    renderAllCards();
  }

  // ---- Sincronización GET ?action=status ----

  async function syncWithSheet() {
    const baseUrl = config.webAppUrl.trim();
    if (!baseUrl) {
      setSettingsOpen(true);
      showToast("Configura primero la Web App URL.", "warning", 3500);
      return;
    }
    if (isSyncing) return;

    isSyncing = true;
    el.btnSync.disabled = true;
    el.syncIcon.classList.add("spinning");
    el.btnSyncLabel.textContent = "Sincronizando...";

    try {
      const separator = baseUrl.includes("?") ? "&" : "?";
      const response = await fetch(`${baseUrl}${separator}action=status`, {
        method: "GET",
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} al consultar la hoja.`);
      }
      const data = await response.json();
      if (!data || data.ok !== true) {
        throw new Error((data && (data.error || data.message)) || "Respuesta inválida del servidor.");
      }

      sheetCache.sheetName = typeof data.sheetName === "string" ? data.sheetName : "Inventario";
      sheetCache.totalRegistros = Number.isFinite(Number(data.totalRegistros)) ? Number(data.totalRegistros) : 0;
      sheetCache.ultimoNumeroEtiqueta = Number.isFinite(Number(data.ultimoNumeroEtiqueta)) ? Number(data.ultimoNumeroEtiqueta) : 0;
      const nextNum = Number.isFinite(Number(data.siguienteNumeroEtiqueta))
        ? Number(data.siguienteNumeroEtiqueta)
        : sheetCache.ultimoNumeroEtiqueta + 1;
      sheetCache.siguienteNumeroEtiqueta = clampLabelNumber(nextNum, DEFAULT_NEXT_LABEL);
      sheetCache.syncedAt = new Date().toISOString();

      const ex = data.existentes && typeof data.existentes === "object" ? data.existentes : {};
      sheetCache.existentes = {
        imei1: Array.isArray(ex.imei1) ? ex.imei1.map((x) => String(x ?? "").trim()).filter(Boolean) : [],
        imei2: Array.isArray(ex.imei2) ? ex.imei2.map((x) => String(x ?? "").trim()).filter(Boolean) : [],
        snCodigo: Array.isArray(ex.snCodigo) ? ex.snCodigo.map((x) => String(x ?? "").trim()).filter(Boolean) : [],
        etiquetas: Array.isArray(ex.etiquetas) ? ex.etiquetas.map(Number).filter(Number.isInteger) : [],
      };

      config.nextLabel = sheetCache.siguienteNumeroEtiqueta;
      el.batchStartLabel.value = String(config.nextLabel);

      persistCache();
      persistConfig();
      refreshAllStatuses();

      showToast(
        `Sincronizado: ${sheetCache.totalRegistros} / ${TARGET_TOTAL}. Siguiente etiqueta: #${config.nextLabel}.`,
        "success",
        3800
      );
    } catch (err) {
      showToast(`Error al sincronizar: ${err && err.message ? err.message : "red/CORS"}.`, "error", 4800);
    } finally {
      isSyncing = false;
      el.btnSync.disabled = false;
      el.syncIcon.classList.remove("spinning");
      el.btnSyncLabel.textContent = "Sincronizar hoja";
    }
  }

  // ---- Modal de confirmación ----

  function askConfirm({ title, message, items = [], okText = "Enviar", cancelText = "Cancelar" }) {
    return new Promise((resolve) => {
      confirmResolver = resolve;
      el.confirmTitle.textContent = title;
      el.confirmMessage.textContent = message;
      el.btnConfirmOk.textContent = okText;
      el.btnConfirmCancel.textContent = cancelText;

      if (items.length > 0) {
        el.confirmList.innerHTML = items.map((item) => `<li>${escapeHtml(item)}</li>`).join("");
        el.confirmList.hidden = false;
      } else {
        el.confirmList.innerHTML = "";
        el.confirmList.hidden = true;
      }
      el.confirmModal.hidden = false;
      el.btnConfirmOk.focus();
    });
  }

  function closeConfirm(result) {
    el.confirmModal.hidden = true;
    const resolver = confirmResolver;
    confirmResolver = null;
    if (resolver) resolver(result);
  }

  // ---- Envío de lote POST (CORS-safe text/plain) ----

  function renderSendResultBanner(data, sentCount) {
    const resumen = data.resumen || {};
    const insertadas = Array.isArray(data.insertadas) ? data.insertadas : [];
    const omitidas = Array.isArray(data.omitidas) ? data.omitidas : [];
    const errores = Array.isArray(data.errores) ? data.errores : [];

    const countIns = Number.isFinite(Number(resumen.insertados)) ? Number(resumen.insertados) : insertadas.length;
    const countOmi = Number.isFinite(Number(resumen.omitidos)) ? Number(resumen.omitidos) : omitidas.length;
    const countErr = Number.isFinite(Number(resumen.errores)) ? Number(resumen.errores) : errores.length;

    el.sendResultPanel.classList.remove("has-issues", "has-failure");
    if (countErr > 0) el.sendResultPanel.classList.add("has-failure");
    else if (countOmi > 0) el.sendResultPanel.classList.add("has-issues");

    el.sendResultTitle.textContent = `Envío completado (${sentCount} ${sentCount === 1 ? "enviada" : "enviadas"})`;
    el.sendResultStats.innerHTML = `
      <span class="stat-pill stat-inserted">${countIns} insertadas</span>
      <span class="stat-pill stat-omitted">${countOmi} omitidas</span>
      <span class="stat-pill stat-error">${countErr} errores</span>
    `;

    let detailsHtml = "";
    for (const item of omitidas) {
      const ref = item.no_etiqueta !== undefined && item.no_etiqueta !== null ? `Etiqueta #${item.no_etiqueta}` : `Registro #${Number(item.index) + 1}`;
      detailsHtml += `<div class="result-item"><strong>Omitida · ${escapeHtml(ref)}:</strong> ${escapeHtml(item.motivo || "Duplicado o regla del servidor.")}</div>`;
    }
    for (const item of errores) {
      const ref = item.no_etiqueta !== undefined && item.no_etiqueta !== null ? `Etiqueta #${item.no_etiqueta}` : `Registro #${Number(item.index) + 1}`;
      detailsHtml += `<div class="result-item is-error"><strong>Error · ${escapeHtml(ref)}:</strong> ${escapeHtml(item.motivo || "Error al insertar.")}</div>`;
    }
    el.sendResultDetails.innerHTML = detailsHtml;
    el.sendResultDetails.hidden = detailsHtml === "";
    el.sendResultPanel.hidden = false;
    el.sendResultPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function addUnique(list, value) {
    if (!value) return;
    if (!list.includes(value)) list.push(value);
  }

  async function sendBatch() {
    const url = config.webAppUrl.trim();
    if (!url) {
      setSettingsOpen(true);
      showToast("Configura primero la Web App URL.", "warning", 3500);
      return;
    }
    if (isSending) return;

    evaluateAllCards();
    const sendableCards = [];
    const blockedNotes = [];
    let reviewCount = 0;

    for (const card of cards) {
      const ev = evaluations.get(card.id);
      if (!ev) continue;
      if (ev.sendable) {
        sendableCards.push(card);
        if (ev.status === "review") reviewCount++;
      } else {
        blockedNotes.push(`Etiqueta #${card.no_etiqueta || "?"}: ${ev.statusLabel}`);
      }
    }

    if (sendableCards.length === 0) {
      showToast("No hay tarjetas válidas para enviar.", "warning");
      return;
    }

    if (blockedNotes.length > 0) {
      const ok = await askConfirm({
        title: "Algunas tarjetas no se enviarán",
        message: `Hay ${blockedNotes.length} tarjeta(s) con duplicados, errores o en análisis. ¿Enviar solo las ${sendableCards.length} válida(s) (${reviewCount} en revisión)? Las demás se conservarán en la cola.`,
        items: blockedNotes,
        okText: `Enviar ${sendableCards.length} válidas`,
        cancelText: "Cancelar",
      });
      if (!ok) return;
    } else if (reviewCount > 0) {
      const ok = await askConfirm({
        title: "Tarjetas marcadas para revisión",
        message: `Hay ${reviewCount} tarjeta(s) con advertencias de revisión. ¿Deseas enviar las ${sendableCards.length} tarjeta(s) de todos modos?`,
        okText: `Enviar ${sendableCards.length}`,
        cancelText: "Revisar primero",
      });
      if (!ok) return;
    }

    const indexToCard = [];
    const registros = sendableCards.map((card) => {
      indexToCard.push(card);
      return {
        no_etiqueta: parseLabelNumber(card.no_etiqueta),
        modelo: card.modelo,
        caja_lote: String(card.caja_lote ?? "").trim(),
        imei_1: String(card.imei_1 ?? "").trim(),
        imei_2: String(card.imei_2 ?? "").trim(),
        sn_codigo: String(card.sn_codigo ?? "").trim(),
        estado_reset: card.estado_reset === "Completado" ? "Completado" : "Pendiente",
        observaciones: String(card.observaciones ?? "").trim(),
      };
    });

    const payload = { action: "insertBatch", registros };

    isSending = true;
    updateBottomBar();

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} al enviar lote.`);
      }

      const data = await response.json();
      if (!data || data.ok !== true) {
        throw new Error((data && (data.error || data.message)) || "El servidor rechazó el lote.");
      }

      const insertadas = Array.isArray(data.insertadas) ? data.insertadas : [];
      const omitidas = Array.isArray(data.omitidas) ? data.omitidas : [];
      const errores = Array.isArray(data.errores) ? data.errores : [];

      const insertedIds = new Set();

      for (const item of insertadas) {
        const card = indexToCard[Number(item.index)];
        if (card) {
          insertedIds.add(card.id);
          addUnique(sheetCache.existentes.imei1, String(card.imei_1 ?? "").trim());
          const sentImei2 = String(card.imei_2 ?? "").trim();
          if (sentImei2) {
            addUnique(sheetCache.existentes.imei2, sentImei2);
          }
          addUnique(sheetCache.existentes.snCodigo, String(card.sn_codigo ?? "").trim());
          const labelNum = parseLabelNumber(card.no_etiqueta);
          if (labelNum !== null && !sheetCache.existentes.etiquetas.includes(labelNum)) {
            sheetCache.existentes.etiquetas.push(labelNum);
          }
        }
        if (item.imei_1) addUnique(sheetCache.existentes.imei1, String(item.imei_1).trim());
        if (item.sn_codigo) addUnique(sheetCache.existentes.snCodigo, String(item.sn_codigo).trim());
        const srvLabel = Number(item.no_etiqueta);
        if (Number.isInteger(srvLabel) && srvLabel >= 1 && !sheetCache.existentes.etiquetas.includes(srvLabel)) {
          sheetCache.existentes.etiquetas.push(srvLabel);
        }
      }

      for (const item of omitidas) {
        const card = indexToCard[Number(item.index)];
        if (card) {
          card.serverStatus = "omitted";
          card.serverMessage = item.motivo || "Omitida por el servidor.";
        }
      }

      for (const item of errores) {
        const card = indexToCard[Number(item.index)];
        if (card) {
          card.serverStatus = "error";
          card.serverMessage = item.motivo || "Error al insertar en la hoja.";
        }
      }

      // Eliminar de la cola únicamente las insertadas
      cards = cards.filter((card) => {
        if (insertedIds.has(card.id)) {
          revokeCardUrls(card);
          return false;
        }
        return true;
      });

      const insertedCount = data.resumen && Number.isFinite(Number(data.resumen.insertados))
        ? Number(data.resumen.insertados)
        : insertedIds.size;

      sheetCache.totalRegistros = Math.max(0, (Number(sheetCache.totalRegistros) || 0) + insertedCount);

      const serverNextLabel = data.siguienteNumeroEtiqueta !== undefined
        ? data.siguienteNumeroEtiqueta
        : data.resumen && data.resumen.siguienteNumeroEtiqueta;
      if (Number.isFinite(Number(serverNextLabel))) {
        const clamped = clampLabelNumber(serverNextLabel, config.nextLabel);
        sheetCache.siguienteNumeroEtiqueta = clamped;
        config.nextLabel = clamped;
        el.batchStartLabel.value = String(clamped);
      }

      persistCache();
      persistConfig();
      renderAllCards();
      renderSendResultBanner(data, sendableCards.length);

      if (omitidas.length === 0 && errores.length === 0) {
        showToast(`Lote guardado: ${insertedCount} tablet(s) insertadas.`, "success", 3800);
      } else {
        showToast(
          `Insertadas: ${insertedCount} · Omitidas: ${omitidas.length} · Errores: ${errores.length}.`,
          errores.length > 0 ? "error" : "warning",
          4800
        );
      }
    } catch (err) {
      el.sendResultPanel.classList.remove("has-issues");
      el.sendResultPanel.classList.add("has-failure");
      el.sendResultTitle.textContent = "Error al enviar lote";
      el.sendResultStats.innerHTML = `<span class="stat-pill stat-error">Envío fallido</span>`;
      el.sendResultDetails.innerHTML = `<div class="result-item is-error">${escapeHtml(err && err.message ? err.message : "Error de red o CORS.")}</div>`;
      el.sendResultDetails.hidden = false;
      el.sendResultPanel.hidden = false;
      showToast("No se pudo enviar el lote. Revisa tu conexión y URL.", "error", 4800);
    } finally {
      isSending = false;
      updateBottomBar();
    }
  }

  // ---- Modal de zoom ----

  function setZoomPhotoIndex(index) {
    const card = cards.find((c) => c.id === zoomState.cardId);
    if (!card || !Array.isArray(card.previewUrls)) return;
    const urls = card.previewUrls.filter(Boolean);
    if (urls.length === 0) return;
    const safeIdx = Math.max(0, Math.min(urls.length - 1, index));
    zoomState.photoIndex = safeIdx;
    el.zoomImage.src = urls[safeIdx];
    el.zoomStage.classList.remove("is-zoomed");
    el.btnZoomToggle.textContent = "2× Zoom";
    el.btnZoomToggle.setAttribute("aria-pressed", "false");
    if (el.zoomPhotoTabs) {
      el.zoomPhotoTabs.querySelectorAll("[data-zoom-index]").forEach((btn) => {
        const btnIdx = Number(btn.dataset.zoomIndex);
        const active = btnIdx === safeIdx;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-selected", String(active));
      });
    }
  }

  function openZoomModal(card, photoIndex = 0) {
    if (!card || !Array.isArray(card.previewUrls)) return;
    const urls = card.previewUrls.filter(Boolean);
    if (urls.length === 0) return;
    zoomState = { cardId: card.id, photoIndex: 0 };
    el.zoomModalTitle.textContent = `Etiqueta #${card.no_etiqueta || "?"} · ${card.modelo}`;
    const details = [];
    if (card.imei_1) details.push(`IMEI 1: ${card.imei_1}`);
    if (card.imei_2) details.push(`IMEI 2: ${card.imei_2}`);
    if (card.sn_codigo) details.push(`S/N: ${card.sn_codigo}`);
    el.zoomModalSubtitle.textContent = details.join(" · ") || "Toca la imagen para ampliar 2×";
    if (el.zoomPhotoTabs) {
      el.zoomPhotoTabs.hidden = urls.length < 2;
    }
    setZoomPhotoIndex(photoIndex);
    el.zoomModal.hidden = false;
    el.btnCloseZoom.focus();
  }

  function closeZoomModal() {
    el.zoomModal.hidden = true;
    el.zoomImage.removeAttribute("src");
    zoomState = { cardId: null, photoIndex: 0 };
  }

  function toggleZoomLevel() {
    const zoomed = el.zoomStage.classList.toggle("is-zoomed");
    el.btnZoomToggle.textContent = zoomed ? "Ajustar" : "2× Zoom";
    el.btnZoomToggle.setAttribute("aria-pressed", String(zoomed));
  }

  // ---- Eventos ----

  function bindEvents() {
    el.btnToggleSettings.addEventListener("click", () => {
      const opening = el.settingsPanel.hidden;
      setSettingsOpen(opening);
      updateConfigWarning();
    });

    el.btnOpenSettingsFromWarning.addEventListener("click", () => {
      setSettingsOpen(true);
      updateConfigWarning();
      if (!config.webAppUrl.trim()) el.cfgWebAppUrl.focus();
      else if (!config.apiKey.trim()) el.cfgApiKey.focus();
    });

    el.btnSync.addEventListener("click", syncWithSheet);

    el.cfgWebAppUrl.addEventListener("input", () => {
      config.webAppUrl = el.cfgWebAppUrl.value.trim();
      persistConfig();
    });

    el.cfgApiKey.addEventListener("input", () => {
      config.apiKey = el.cfgApiKey.value.trim();
      persistConfig();
    });

    el.btnToggleKey.addEventListener("click", () => {
      const showing = el.cfgApiKey.type === "text";
      el.cfgApiKey.type = showing ? "password" : "text";
      el.btnToggleKey.textContent = showing ? "Mostrar" : "Ocultar";
      el.btnToggleKey.setAttribute("aria-pressed", String(!showing));
    });

    if (el.cfgOcrEngine) {
      el.cfgOcrEngine.addEventListener("change", () => {
        const val = el.cfgOcrEngine.value;
        config.ocrEngine = (val === "local" || val === "gemini" || val === "auto") ? val : "auto";
        persistConfig();
      });
    }

    el.cfgModel.addEventListener("input", () => {
      config.model = el.cfgModel.value.trim() || getDefaultModel();
      persistConfig();
    });

    el.cfgDefaultReset.addEventListener("change", () => {
      config.defaultResetState = el.cfgDefaultReset.value === "Completado" ? "Completado" : DEFAULT_RESET_STATE;
      persistConfig();
    });

    el.batchLote.addEventListener("input", () => {
      config.cajaLote = el.batchLote.value;
      persistConfig();
    });

    el.btnApplyLote.addEventListener("click", () => {
      const lote = el.batchLote.value.trim();
      if (!lote) {
        showToast("Escribe un nombre de CAJA/LOTE primero.", "warning");
        return;
      }
      config.cajaLote = lote;
      persistConfig();
      if (cards.length === 0) {
        showToast(`Lote por defecto actualizado a "${lote}".`, "success");
        return;
      }
      for (const card of cards) {
        card.caja_lote = lote;
        syncCardInputsFromModel(card);
      }
      showToast(`"${lote}" aplicado a ${cards.length} tarjeta(s).`, "success");
    });

    el.batchStartLabel.addEventListener("change", () => {
      const val = clampLabelNumber(el.batchStartLabel.value, DEFAULT_NEXT_LABEL);
      config.nextLabel = val;
      el.batchStartLabel.value = String(val);
      persistConfig();
    });

    el.btnRenumber.addEventListener("click", renumberQueue);

    if (el.btnModeSingle) {
      el.btnModeSingle.addEventListener("click", () => setCaptureMode("single"));
    }
    if (el.btnModeDual) {
      el.btnModeDual.addEventListener("click", () => setCaptureMode("dual_zuum"));
    }

    el.cameraInput.addEventListener("change", () => {
      handleFilesSelected(el.cameraInput.files);
      el.cameraInput.value = "";
    });

    el.galleryInput.addEventListener("change", () => {
      handleFilesSelected(el.galleryInput.files);
      el.galleryInput.value = "";
    });

    if (el.dualCameraInput) {
      el.dualCameraInput.addEventListener("change", () => {
        handleDualCameraFile(el.dualCameraInput.files);
        el.dualCameraInput.value = "";
      });
    }

    if (el.dualGalleryInput) {
      el.dualGalleryInput.addEventListener("change", () => {
        handleDualGalleryFiles(el.dualGalleryInput.files);
        el.dualGalleryInput.value = "";
      });
    }

    if (el.btnClearDualSlot1) {
      el.btnClearDualSlot1.addEventListener("click", () => {
        clearStagedDualPhoto(true);
        showToast("Foto 1 descartada.", "info", 2000);
      });
    }

    if (el.cardPhotoInput) {
      el.cardPhotoInput.addEventListener("change", () => {
        handleCardPhotoSelected(el.cardPhotoInput.files);
        el.cardPhotoInput.value = "";
      });
    }

    el.btnAddManual.addEventListener("click", addManualCard);

    el.btnClearQueue.addEventListener("click", async () => {
      if (cards.length === 0) return;
      const ok = await askConfirm({
        title: "Vaciar cola",
        message: `¿Seguro que deseas eliminar las ${cards.length} tarjeta(s) de la cola? Esta acción no borra nada de Google Sheets.`,
        okText: "Vaciar cola",
        cancelText: "Cancelar",
      });
      if (!ok) return;
      for (const card of cards) {
        revokeCardUrls(card);
      }
      cards = [];
      ocrQueue = [];
      renderAllCards();
      showToast("Cola vaciada.", "info");
    });

    el.btnCloseResult.addEventListener("click", () => {
      el.sendResultPanel.hidden = true;
    });

    el.btnSendBatch.addEventListener("click", sendBatch);

    // Delegación de eventos en la lista de tarjetas
    el.cardsList.addEventListener("input", (event) => {
      const target = event.target;
      const article = target.closest(".tablet-card");
      if (!article) return;
      const card = cards.find((c) => c.id === article.dataset.cardId);
      if (!card) return;
      const field = target.dataset.field;
      if (!field) return;

      if (field === "no_etiqueta") {
        card.no_etiqueta = target.value;
      } else if (field === "caja_lote") {
        card.caja_lote = target.value;
      } else if (field === "imei_1") {
        card.imei_1 = target.value;
      } else if (field === "imei_2") {
        card.imei_2 = target.value;
      } else if (field === "sn_codigo") {
        card.sn_codigo = target.value;
      } else if (field === "observaciones") {
        card.observaciones = target.value;
      }

      if (card.serverStatus) {
        card.serverStatus = null;
        card.serverMessage = "";
      }
      refreshAllStatuses();
    });

    el.cardsList.addEventListener("change", (event) => {
      const target = event.target;
      const article = target.closest(".tablet-card");
      if (!article) return;
      const card = cards.find((c) => c.id === article.dataset.cardId);
      if (!card) return;
      const field = target.dataset.field;
      if (!field) return;

      if (field === "modelo") {
        card.modelo = target.value === MODEL_ZUUM ? MODEL_ZUUM : MODEL_GHIA;
      } else if (field === "estado_reset") {
        card.estado_reset = target.value === "Completado" ? "Completado" : "Pendiente";
      }

      if (card.serverStatus) {
        card.serverStatus = null;
        card.serverMessage = "";
      }
      refreshAllStatuses();
    });

    el.cardsList.addEventListener("click", (event) => {
      const actionEl = event.target.closest("[data-action]");
      if (!actionEl) return;
      const article = actionEl.closest(".tablet-card");
      if (!article) return;
      const card = cards.find((c) => c.id === article.dataset.cardId);
      if (!card) return;

      const action = actionEl.dataset.action;
      if (action === "zoom") {
        const photoIdx = Number(actionEl.dataset.photoIndex || 0);
        openZoomModal(card, Number.isFinite(photoIdx) ? photoIdx : 0);
      } else if (action === "add-photo2" || action === "replace-photo2") {
        if (!el.cardPhotoInput) return;
        pendingCardPhotoTarget = { cardId: card.id, slotIndex: 1 };
        el.cardPhotoInput.click();
      } else if (action === "replace-photo1") {
        if (!el.cardPhotoInput) return;
        pendingCardPhotoTarget = { cardId: card.id, slotIndex: 0 };
        el.cardPhotoInput.click();
      } else if (action === "delete") {
        removeCard(card.id);
      } else if (action === "dismiss-ocr") {
        card.ocrDismissed = true;
        refreshAllStatuses();
      } else if (action === "reanalyze") {
        if (!cardHasFiles(card)) return;
        if (config.ocrEngine === "gemini" && !config.apiKey.trim()) {
          setSettingsOpen(true);
          showToast("Agrega tu Gemini API Key antes de re-analizar.", "warning");
          return;
        }
        card.ocrStatus = "queued";
        card.ocrError = "";
        card.ocrDismissed = false;
        refreshAllStatuses();
        enqueueOcr([card.id]);
      }
    });

    // Zoom modal
    el.btnCloseZoom.addEventListener("click", closeZoomModal);
    el.btnZoomToggle.addEventListener("click", toggleZoomLevel);
    el.zoomImage.addEventListener("click", toggleZoomLevel);
    if (el.zoomPhotoTabs) {
      el.zoomPhotoTabs.addEventListener("click", (event) => {
        const btn = event.target.closest("[data-zoom-index]");
        if (!btn) return;
        setZoomPhotoIndex(Number(btn.dataset.zoomIndex));
      });
    }
    el.zoomModal.addEventListener("click", (event) => {
      if (event.target === el.zoomModal) closeZoomModal();
    });

    // Confirm modal
    el.btnConfirmCancel.addEventListener("click", () => closeConfirm(false));
    el.btnConfirmOk.addEventListener("click", () => closeConfirm(true));
    el.confirmModal.addEventListener("click", (event) => {
      if (event.target === el.confirmModal) closeConfirm(false);
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        if (!el.zoomModal.hidden) closeZoomModal();
        else if (!el.confirmModal.hidden) closeConfirm(false);
      }
    });

    // Evitar pérdida accidental de cola con tarjetas pendientes
    window.addEventListener("beforeunload", (event) => {
      if (cards.length > 0) {
        event.preventDefault();
        event.returnValue = "";
      }
    });
  }

  // ---- Inicialización ----

  function renderEngineTagHtml(ocrEngine) {
    const engine = String(ocrEngine ?? "").trim();
    if (!engine) return "";
    if (engine === "local") {
      return `<span class="card-meta-tag" style="background:#fef3c7;color:#92400e;">&#9888; OCR Local</span>`;
    }
    if (engine.startsWith("gemini:")) {
      const modelName = engine.slice("gemini:".length) || "Gemini";
      return `<span class="card-meta-tag" style="background:#e0f2fe;color:#075985;">IA: ${escapeHtml(modelName)}</span>`;
    }
    return `<span class="card-meta-tag">${escapeHtml(engine)}</span>`;
  }

  function encodeConfigToHash(payload) {
    const json = JSON.stringify(payload);
    const bytes = new TextEncoder().encode(json);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  function decodeConfigFromHash(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const json = new TextDecoder().decode(bytes);
    return JSON.parse(json);
  }

  function applyConfigFromUrlHash() {
    try {
      const hash = String(window.location.hash || "");
      if (!hash.startsWith("#cfg=")) return false;
      const encoded = decodeURIComponent(hash.slice("#cfg=".length));
      if (!encoded) return false;
      const parsed = decodeConfigFromHash(encoded);
      if (!parsed || typeof parsed !== "object") return false;

      if (typeof parsed.webAppUrl === "string") config.webAppUrl = parsed.webAppUrl.trim();
      if (typeof parsed.apiKey === "string") config.apiKey = parsed.apiKey.trim();
      if (typeof parsed.model === "string" && parsed.model.trim()) config.model = parsed.model.trim();
      if (parsed.ocrEngine === "auto" || parsed.ocrEngine === "local" || parsed.ocrEngine === "gemini") {
        config.ocrEngine = parsed.ocrEngine;
      }
      if (typeof parsed.cajaLote === "string" && parsed.cajaLote.trim()) {
        config.cajaLote = parsed.cajaLote.trim();
      }
      persistConfig();

      if (window.history && typeof window.history.replaceState === "function") {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async function shareConfigLink() {
    if (!config.webAppUrl.trim() && !config.apiKey.trim()) {
      showToast("Primero llena la Web App URL y la Gemini API Key.", "warning", 3500);
      return;
    }
    const payload = {
      webAppUrl: config.webAppUrl.trim(),
      apiKey: config.apiKey.trim(),
      model: (config.model || getDefaultModel()).trim(),
      ocrEngine: config.ocrEngine || "auto",
      cajaLote: config.cajaLote || DEFAULT_LOTE,
    };
    const encoded = encodeURIComponent(encodeConfigToHash(payload));
    const url = `${window.location.origin}${window.location.pathname}#cfg=${encoded}`;

    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(url);
        showToast("Enlace configurado copiado. Compártelo por chat seguro.", "success", 3800);
        return;
      }
    } catch (_) {
      // Fallback a prompt manual
    }
    window.prompt("Copia este enlace configurado para tus compañeras:", url);
  }

  function init() {
    const importedFromHash = applyConfigFromUrlHash();

    el.cfgWebAppUrl.value = config.webAppUrl;
    el.cfgApiKey.value = config.apiKey;
    if (el.cfgOcrEngine) el.cfgOcrEngine.value = config.ocrEngine;
    el.cfgModel.value = config.model;
    el.cfgDefaultReset.value = config.defaultResetState;
    el.batchLote.value = config.cajaLote;
    el.batchStartLabel.value = String(config.nextLabel);

    updateHeaderProgress();
    updateConfigWarning();
    setCaptureMode(config.captureMode);
    renderAllCards();
    bindEvents();

    if (el.btnShareConfig) {
      el.btnShareConfig.addEventListener("click", shareConfigLink);
    }

    if (importedFromHash) {
      setSettingsOpen(false);
      showToast("Configuración importada automáticamente.", "success", 3800);
      if (config.webAppUrl.trim()) {
        syncWithSheet();
      }
    } else if (!config.webAppUrl.trim() && !config.apiKey.trim()) {
      // Si aún no hay configuración guardada, abrir el panel al inicio para guiar al usuario
      setSettingsOpen(true);
      updateConfigWarning();
    }
  }

  init();
})();
