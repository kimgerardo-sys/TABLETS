# Inventario Móvil de 502 Tablets

Herramienta web móvil (sin build ni servidor propio) para inventariar 502 tablets **GHIA Vector 4G LTE** y **ZUUM NOVUS TAB** usando la cámara del teléfono, reconocimiento óptico asistido por **Gemini Vision API**, revisión humana rápida y guardado transaccional en **Google Sheets** mediante **Google Apps Script**.

---

## 1. Resumen del proyecto y arquitectura

El objetivo es permitir que hasta **2 operadores simultáneos** capturen etiquetas físicas desde el celular sin errores de transcripción ni pérdida de ceros a la izquierda en IMEIs o números de serie.

```text
+-----------------+     +----------------------+     +-----------------------+
|  Celular        |     |  Gemini Vision API   |     |  Vista previa         |
|  (Cámara web /  +---->+  (gemini-3.8-flash)  +---->+  editable y validación|
|   compresión)   |     |  JSON Schema estricto|     |  Luhn / revisión      |
+-----------------+     +----------------------+     +-----------+-----------+
                                                                 |
                                    POST text/plain;charset=utf-8|
                                                                 v
+-------------------------------+     LockService + '@'     +---------------------------+
|  Google Sheets                |<--------------------------+  Google Apps Script       |
|  "Inventario 502 Tablets"     |                           |  Web App (Code.gs)        |
|  Pestaña: Inventario (A:H)    +-------------------------->+  GET ?action=status       |
+-------------------------------+   Deduplicación y conteo  +---------------------------+
```

### Características principales
- **Interfaz móvil ligera** publicable en GitHub Pages (`index.html`, `styles.css`, `app.js`).
- **OCR estructurado** en `ocr.js` con esquema JSON (`ocr-schema.json`) y validación local (dígito verificador Luhn, longitud, caracteres dudosos `0`/`O` y `1`/`I`).
- **Regla de modelos automática**:
  - `GHIA Vector 4G LTE` (etiqueta blanca, 1 foto): requiere `IMEI 1`, `IMEI 2` y `S/N`.
  - `ZUUM NOVUS TAB` (pantalla Android, **2 fotos** en el modo `ZUUM Pantalla (2 fotos)`): lee `Modelo`/`Número de serie` + `Marca`/`IMEI (ranura de SIM 1)`/`IMEI (ranura de SIM 2)` en cualquier orden y guarda `IMEI 1`, `IMEI 2` y `S/N-CODIGO` en la misma hoja `Inventario`.
  - `ZUUM NOVUS TAB` (etiqueta negra, 1 foto): requiere `IMEI 1` y `Código` (`S/N-CODIGO`); `IMEI 2` puede quedar vacío (`""`) si la etiqueta solo trae un IMEI, o conservarse si trae dos.
- **Protección contra corrupción en Sheets**: IMEIs y `S/N-CODIGO` siempre viajan como `string`, se guardan con apóstrofe inicial (`'`) y formato de texto plano (`@`).
- **Concurrencia segura**: `Code.gs` usa `LockService.getScriptLock()` para evitar choques entre los 2 operadores y deduplica contra IMEIs (incluyendo cruces `IMEI 1` ↔ `IMEI 2`), `S/N-CODIGO` y etiquetas ya registradas.

---

## 2. Estructura de archivos del repositorio

| Archivo | Responsabilidad |
|---|---|
| `index.html` | Estructura de la app móvil; carga `styles.css`, luego `ocr.js` y después `app.js`. |
| `styles.css` | Estilos mobile-first para captura, tarjetas de revisión y cola de lote. |
| `app.js` | Estado local, flujo de cámara, cola de envío, sincronización `status` y POST `text/plain` a Apps Script. |
| `ocr.js` | Módulo `window.TabletOCR` (y `module.exports` en Node): compresión de imagen, llamada a Gemini, validación Luhn y normalización. |
| `ocr-schema.json` | Definición de `responseSchema` para la salida estructurada de Gemini Vision API. |
| `Code.gs` | Web App de Google Apps Script (`doGet`, `doPost`, `testSetup`, bloqueo con `LockService`, deduplicación y formato `@`). |
| `README.md` | Esta guía de arquitectura, despliegue, operación y pruebas. |
| `tests/verify-contracts.mjs` | Suite de pruebas automatizadas en Node.js (sin dependencias externas) con sandbox de `Code.gs` y unit tests de `ocr.js`. |

---

## 3. Contrato JSON unificado

### Hoja de cálculo destino
- **Nombre:** `Inventario 502 Tablets`
- **Spreadsheet ID:** `1f59kgIku7Tyx9-LCNsEILcWZY-YHhtoH5ffiLXFYPUw`
- **URL:** `https://docs.google.com/spreadsheets/d/1f59kgIku7Tyx9-LCNsEILcWZY-YHhtoH5ffiLXFYPUw/edit`
- **Pestaña:** `Inventario` (columnas `A:H`; etiquetas `1` y `2` ya registradas inicialmente)

| Columna | Encabezado | Tipo / Regla |
|---|---|---|
| `A` | `No. Etiqueta` | Entero/número de secuencia (`1`–`502`) |
| `B` | `Modelo` | `"GHIA Vector 4G LTE"` o `"ZUUM NOVUS TAB"` |
| `C` | `CAJA/LOTE` | Texto (ej. `"Lote 1"`, hasta 48 cajas) |
| `D` | `IMEI 1` | **Siempre `string`**, apóstrofe inicial `'` y formato `@` |
| `E` | `IMEI 2` | **Siempre `string`**, apóstrofe inicial `'` y formato `@` si viene informado (GHIA y ZUUM pantalla); `""` solo si la etiqueta no trae segundo IMEI |
| `F` | `S/N-CODIGO` | **Siempre `string`**, apóstrofe inicial `'` y formato `@` |
| `G` | `Estado Reset` | `"Pendiente"` o `"Completado"` |
| `H` | `Observaciones` | Texto libre (`string`) |

### Reglas transversales obligatorias
1. **Tipos estrictos:** `imei_1`, `imei_2` y `sn_codigo` son **siempre** `string` (nunca números) para conservar ceros a la izquierda y los 15 dígitos exactos de IMEI.
2. **GHIA vs ZUUM:**
   - **GHIA Vector 4G LTE**: etiqueta blanca (1 foto), 2 IMEIs distintos (`imei_1`, `imei_2`) y `sn_codigo` (`S/N`).
   - **ZUUM NOVUS TAB (modo 2 fotos — pantalla Android)**: 2 fotos en cualquier orden (`Modelo`/`Número de serie` y `Marca`/`IMEI ranura de SIM 1` y `SIM 2`), guardando `imei_1`, `imei_2` y `sn_codigo` en la misma pestaña `Inventario`.
   - **ZUUM NOVUS TAB (etiqueta negra, 1 foto)**: `imei_1` y `sn_codigo` (`Código`); `imei_2` se conserva si existe o queda `""` si solo tiene un IMEI.
3. **CORS en navegador:** Las peticiones `POST` desde GitHub Pages a Apps Script usan `Content-Type: text/plain;charset=utf-8` (evita el preflight `OPTIONS` que Apps Script no responde).
4. **Texto plano en Sheets:** Al escribir en `D:F`, `Code.gs` antepone `'` a los valores no vacíos y aplica `setNumberFormat('@')`. Al leer en `status`, devuelve los valores sin apóstrofe inicial.

### `GET <WEB_APP_URL>?action=status`
Respuesta JSON:
```json
{
  "ok": true,
  "sheetName": "Inventario",
  "totalRegistros": 2,
  "ultimoNumeroEtiqueta": 2,
  "siguienteNumeroEtiqueta": 3,
  "existentes": {
    "imei1": ["352099001761486", "490154203237518"],
    "imei2": ["352099001761494"],
    "snCodigo": ["00987654", "ZUUM0002"],
    "etiquetas": [1, 2]
  }
}
```

### `POST <WEB_APP_URL>` (`Content-Type: text/plain;charset=utf-8`)
Petición JSON:
```json
{
  "action": "insertBatch",
  "registros": [
    {
      "no_etiqueta": 3,
      "modelo": "GHIA Vector 4G LTE",
      "caja_lote": "Lote 1",
      "imei_1": "352099001761502",
      "imei_2": "352099001761510",
      "sn_codigo": "0012345",
      "estado_reset": "Pendiente",
      "observaciones": ""
    }
  ]
}
```

Respuesta JSON:
```json
{
  "ok": true,
  "resumen": {
    "recibidos": 1,
    "insertados": 1,
    "omitidos": 0,
    "errores": 0
  },
  "insertadas": [],
  "omitidas": [],
  "errores": [],
  "siguienteNumeroEtiqueta": 4
}
```

### API de `window.TabletOCR` (`ocr.js`, con `module.exports` para Node)
- `DEFAULT_MODEL`: `"gemini-3.8-flash"`
- `OCR_PROMPT`: prompt optimizado para distinguir etiquetas GHIA (blanca) y ZUUM (negra).
- `RESPONSE_SCHEMA`: esquema JSON para la salida estructurada de Gemini.
- `compressImageFile(file, maxDimension, quality)`: comprime la foto antes de enviarla.
- `isValidLuhn(digits)`: valida el dígito verificador Luhn de un IMEI.
- `validateAndNormalizeResult(raw)`: devuelve:
  ```json
  {
    "etiqueta_color": "blanca | negra | desconocida",
    "modelo": "GHIA Vector 4G LTE | ZUUM NOVUS TAB",
    "imei_1": "string",
    "imei_2": "string",
    "sn_codigo": "string",
    "requiere_revision": false,
    "motivos_revision": [],
    "observaciones": "",
    "confianza": "alta | media | baja"
  }
  ```
- `analyzeLabelImage(file, { apiKey, model })`: ejecuta compresión, llamada a Gemini y normalización.

---

## 4. Despliegue de `Code.gs` como Web App en Google Apps Script

1. Abre la hoja **Inventario 502 Tablets**:  
   `https://docs.google.com/spreadsheets/d/1f59kgIku7Tyx9-LCNsEILcWZY-YHhtoH5ffiLXFYPUw/edit`
2. Ve al menú **Extensiones → Apps Script**.
3. Borra el contenido de ejemplo de `Code.gs` y pega el contenido completo del archivo [`Code.gs`](./Code.gs) de este repositorio. Guarda con `Ctrl+S` (o `Cmd+S`).
4. En la barra superior del editor, selecciona la función **`testSetup`** y pulsa **Ejecutar**.
   - Cuando Google solicite permisos, pulsa **Revisar permisos**, elige tu cuenta, ve a **Configuración avanzada → Ir a (nombre del proyecto) (no seguro)** y acepta **Permitir**.
   - Confirma en el registro de ejecución que la pestaña `Inventario` y el acceso al Spreadsheet funcionaron correctamente.
5. Pulsa **Implementar → Nueva implementación**.
6. En el engranaje de **Seleccionar tipo**, elige **Aplicación web**.
7. Configura exactamente:
   - **Descripción:** `Inventario 502 Tablets v1`
   - **Ejecutar como:** *Yo*
   - **Quién tiene acceso:** *Cualquier persona*
8. Pulsa **Implementar** y copia la **URL de la aplicación web** (termina en `/exec`).
9. Verifica rápidamente la URL abriéndola en el navegador con `?action=status`: debe responder JSON con `"ok": true` y `"totalRegistros": 2`.

> **Importante:** Cada vez que modifiques `Code.gs` en el futuro (incluyendo esta actualización para guardar `IMEI 2` en tablets **ZUUM NOVUS TAB**), debes ir a **Implementar → Administrar implementaciones → Editar (lápiz) → Versión: *Nueva versión* → Implementar**. Guardar el archivo por sí solo **no** actualiza la URL `/exec` publicada.

---

## 5. Configuración de Gemini API Key

1. Entra a **Google AI Studio** (`https://aistudio.google.com/`) y genera una API Key.
2. En la interfaz móvil de la app, pega tu API Key y la **URL de la Web App** (`/exec`). El modelo predeterminado es **`gemini-3.8-flash`**.

### Recomendaciones de seguridad para 2 operadores
- **Nunca subas (commitees) la API Key a GitHub**, especialmente en un repositorio público para GitHub Pages. Cada operador la pega localmente en el dispositivo (`localStorage`).
- **Restringe la API Key** en Google Cloud Console (límite por API a *Generative Language API* y, si aplica, restricción por dominio HTTP referrer `https://<tu-usuario>.github.io/*`).
- **Configura límites de cuota/presupuesto** acordes al volumen de ~502 imágenes (más reintentos).
- **Rota o elimina la API Key** en Google AI Studio en cuanto concluya el inventario de las 502 tablets.

---

## 6. Publicación en GitHub Pages y operación con 2 personas

### Publicación en GitHub Pages
1. Sube los archivos del proyecto a la rama **`main`** en la raíz (`/`).
2. En el repositorio de GitHub ve a **Settings → Pages**.
3. En **Build and deployment**:
   - **Source:** *Deploy from a branch*
   - **Branch:** `main` / `/ (root)`
4. Guarda y espera 1–2 minutos a que GitHub muestre la URL pública `https://<usuario>.github.io/<repositorio>/`.
5. Abre esa URL desde el navegador de ambos celulares (Chrome en Android o Safari en iOS) y configura la **URL `/exec`** y la **API Key de Gemini**.

### Flujo operativo para 2 personas simultáneas
Para avanzar rápido sobre las 502 tablets (hasta 48 cajas/lotes) sin pisar números de etiqueta:
1. **Sincronizar antes de empezar cada caja:** Ambos operadores pulsan **Sincronizar estado** (`GET ?action=status`).
2. **Separar rangos o cajas:**
   - Operador A trabaja, por ejemplo, en cajas impares (`Lote 1`, `Lote 3`, …) con un bloque asignado de etiquetas físicas.
   - Operador B trabaja en cajas pares (`Lote 2`, `Lote 4`, …) con su propio bloque de etiquetas físicas.
3. **Escanear y revisar en vista previa:** Verificar visualmente las alertas (`requiere_revision: true`) antes de agregar al lote.
4. **Enviar por lote (5–15 tablets por envío):** `Code.gs` usa `LockService` para serializar los dos envíos si llegan al mismo segundo, evita duplicados y devuelve `siguienteNumeroEtiqueta` actualizado.
5. **Re-sincronizar si hubo colisión:** Si una tablet fue omitida por etiqueta o IMEI duplicado, la respuesta incluye el motivo exacto en `omitidas` para corregir sin perder datos.

---

## 7. Prueba inicial con `Lote 1` (etiquetas `3` a `9`)

Antes de escanear las 500 tablets restantes, ejecuta este checklist completo con **`Lote 1`** (7 tablets, etiquetas `3` a `9`):

- [ ] **Sincronización inicial:** Al abrir la app, `status` reporta `totalRegistros: 2`, `ultimoNumeroEtiqueta: 2`, `siguienteNumeroEtiqueta: 3`.
- [ ] **Caso GHIA blanca:** Escanea una **GHIA Vector 4G LTE**. Verifica que detecte etiqueta blanca, `Modelo = "GHIA Vector 4G LTE"`, 2 IMEIs válidos de 15 dígitos y `S/N` correcto.
- [ ] **Caso ZUUM pantalla (2 fotos):** Selecciona la pestaña **ZUUM Pantalla (2 fotos)**, toma o sube las 2 fotos en cualquier orden (pantalla de `Modelo / Número de serie` y pantalla de `Marca / IMEI SIM 1 y SIM 2`). Verifica que combine `Modelo = "ZUUM NOVUS TAB"`, `IMEI 1`, `IMEI 2` y `S/N-CODIGO` en la misma tarjeta.
- [ ] **Caso ZUUM etiqueta negra (1 foto):** Si alguna unidad trae etiqueta negra de un solo IMEI, usa **Etiqueta (1 foto)**. Verifica que `IMEI 2` pueda quedar vacío (`""`).
- [ ] **Revisión manual (`0`/`O`, `1`/`I` o reflejo):** Toma una foto con ángulo o reflejo parcial. Confirma que la app marque `requiere_revision = true`, muestre los motivos en `observaciones` y permita editar manualmente antes de enviar.
- [ ] **Detección de duplicado:** Intenta registrar un IMEI ya existente (por ejemplo, el de la etiqueta `1` o uno repetido dentro del mismo lote) y confirma que el backend lo mande a `omitidas` sin insertarlo dos veces.
- [ ] **Envío del lote completo:** Envía `Lote 1` y verifica el resumen (`recibidos`, `insertados`, `omitidos`, `errores`).
- [ ] **Verificación directa en Google Sheets:** Abre la pestaña `Inventario` y revisa las columnas **`D:F`**:
  - Ningún IMEI aparece en notación científica (ej. **no** `3.52E+14`).
  - Las celdas conservan formato de texto plano (`@`) y ceros a la izquierda (ej. `0012345`).
  - En filas **ZUUM (2 fotos / pantalla)**, la columna `E` (`IMEI 2`) conserva los 15 dígitos como texto sin notación científica.
  - En filas **ZUUM (etiqueta negra de 1 IMEI)**, la columna `E` (`IMEI 2`) puede quedar vacía.

---

## 8. Pruebas automatizadas locales

La suite de contratos no requiere `npm install` ni dependencias externas; utiliza únicamente módulos nativos de Node.js (`node:assert/strict`, `node:fs`, `node:path`, `node:vm`, `node:module`).

Ejecuta desde la raíz del repositorio:

```bash
node tests/verify-contracts.mjs
```

### Qué valida
1. Existencia de todos los archivos del repositorio, sintaxis válida en `Code.gs`, `ocr.js` y `app.js`, y presencia de `responseSchema` en `ocr-schema.json`.
2. Referencias en `index.html` (`styles.css`, `ocr.js` antes que `app.js`) y uso de `text/plain` en `app.js` para evitar preflight CORS.
3. Pruebas unitarias de `ocr.js`: `DEFAULT_MODEL === 'gemini-3.8-flash'`, `isValidLuhn`, casos GHIA válido, ZUUM válido (descartando `imei_2`), y dígitos dudosos (`0`/`O`, `1`/`I`) / longitud inválida.
4. Simulación en sandbox de `Code.gs`: `doGet?action=status`, `doPost` con `Lote 1` (etiquetas `3` a `9`, mezcla GHIA/ZUUM, cero inicial `'0012345'`, duplicado de IMEI y duplicado de `S/N`), verificación de prefijo `'` y formato `'@'` en `D:F`, cruce `IMEI 2` → `IMEI 1` en segundo `doPost`, y liberación garantizada de `LockService.releaseLock()`.

Código de salida `0` indica que todas las pruebas pasaron; `1` indica algún fallo.

---

## 9. Solución rápida de problemas comunes

| Problema | Causa probable | Solución |
|---|---|---|
| **Error de CORS / "Failed to fetch"** | Se envió `Content-Type: application/json` o la Web App no está pública. | Verifica que el `POST` use `Content-Type: text/plain;charset=utf-8`. En Apps Script confirma *Quién tiene acceso: Cualquier persona* y usa la URL `/exec` (no `/dev`). |
| **Permisos denegados o respuesta HTML de login** | Falta autorizar `Code.gs` o se implementó como *"Usuario que accede"*. | Ejecuta `testSetup` en el editor de Apps Script, autoriza los permisos y re-implementa con *Ejecutar como: Yo* y *Quién tiene acceso: Cualquier persona* (creando **Nueva versión**). |
| **Notación científica o ceros perdidos (`3.52E+14`)** | Se pegaron datos manualmente sin texto plano o se cambió el formato de columna. | Asegúrate de que `Code.gs` anteponga `'` y aplique `setNumberFormat('@')` en `D:F`. En Sheets selecciona `D:F → Formato → Número → Texto sin formato`. |
| **Error HTTP `429` (cuota / rate limit)** | Demasiadas llamadas seguidas a Gemini Vision API. | Espera unos segundos y reintenta solo la foto fallida. Si los 2 operadores escanean a la vez muy rápido, revisa los límites de RPM en Google AI Studio. |
| **La cámara no abre en iOS/Android** | La página se abrió por `http://` o sin permiso de cámara. | Usa siempre **HTTPS** (GitHub Pages lo provee por defecto). En Safari/Chrome verifica permisos de cámara del sitio y usa el selector nativo (`capture="environment"`) si la vista en vivo se bloquea. |
