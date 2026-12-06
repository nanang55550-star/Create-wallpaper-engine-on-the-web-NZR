(function (global) {
  "use strict";

  // Precomputed CRC-32 table for pure-JS ZIP packaging
  const CRC_TABLE = (function () {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[i] = c >>> 0;
    }
    return table;
  })();

  async function crc32Blob(blob) {
    let crc = 0xffffffff;
    const CH = 4 * 1024 * 1024;
    for (let o = 0; o < blob.size; o += CH) {
      const u8 = new Uint8Array(await blob.slice(o, o + CH).arrayBuffer());
      for (let i = 0; i < u8.length; i++) crc = CRC_TABLE[(crc ^ u8[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  // Input: [{ path, blob }]. Blob tidak digandakan ke memori, jadi aman untuk video besar.
  async function buildZipBlob(files) {
    const enc = new TextEncoder();
    const now = new Date();
    const dt = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const dd = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const parts = [];
    const central = [];
    let offset = 0;

    for (const f of files) {
      const name = enc.encode(f.path);
      const size = f.blob.size;
      const crc = await crc32Blob(f.blob);

      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);
      lh.setUint16(4, 20, true);
      lh.setUint16(6, 0x0800, true); // UTF-8
      lh.setUint16(10, dt, true);
      lh.setUint16(12, dd, true);
      lh.setUint32(14, crc, true);
      lh.setUint32(18, size, true);
      lh.setUint32(22, size, true);
      lh.setUint16(26, name.length, true);
      parts.push(lh.buffer, name, f.blob);

      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true);
      ch.setUint16(4, 20, true);
      ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true);
      ch.setUint16(12, dt, true);
      ch.setUint16(14, dd, true);
      ch.setUint32(16, crc, true);
      ch.setUint32(20, size, true);
      ch.setUint32(24, size, true);
      ch.setUint16(28, name.length, true);
      ch.setUint32(42, offset, true);
      central.push(ch.buffer, name);
      offset += 30 + name.length + size;
    }

    const centralSize = central.reduce((acc, p) => acc + p.byteLength, 0);
    const eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(8, files.length, true);
    eocd.setUint16(10, files.length, true);
    eocd.setUint32(12, centralSize, true);
    eocd.setUint32(16, offset, true);
    return new Blob([...parts, ...central, eocd.buffer], { type: "application/zip" });
  }

  // Format PKGV0001, identik dengan pack_mpkg.py (tanpa perlu Python).
  function buildMpkgBlob(files, magic = "PKGV0001") {
    const enc = new TextEncoder();
    const u32 = (...v) => {
      const d = new DataView(new ArrayBuffer(4 * v.length));
      v.forEach((x, i) => d.setUint32(i * 4, x, true));
      return d.buffer;
    };
    const lp = (text) => {
      const b = enc.encode(text);
      return [u32(b.length), b];
    };
    const sorted = [...files].sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
    const head = [...lp(magic), u32(sorted.length)];
    let off = 0;
    for (const f of sorted) {
      head.push(...lp(f.path), u32(off, f.blob.size));
      off += f.blob.size;
    }
    return new Blob([...head, ...sorted.map((f) => f.blob)], { type: "application/octet-stream" });
  }

  function generateStandaloneIndexHtml(title) {
    const safeTitle = (title || "Layered Live Wallpaper")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle}</title>
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: #000000;
    }
    canvas {
      display: block;
      width: 100vw;
      height: 100vh;
    }
  </style>
</head>
<body>
  <canvas id="wallpaper-canvas"></canvas>
  <script src="config.js"></script>
  <script src="player.js"></script>
</body>
</html>
`;
  }

  function generateStandalonePlayerJs() {
    return `(function () {
  "use strict";

  const VS_SRC = \`
    attribute vec2 a_position;
    attribute vec2 a_texCoord;
    varying vec2 v_uv;
    uniform float u_canvasAspect;
    uniform float u_mediaAspect;
    uniform int u_fitMode;
    uniform float u_scale;
    uniform vec2 u_offset;
    uniform float u_rotation;
    uniform vec2 u_flip;

    void main() {
      gl_Position = vec4(a_position, 0.0, 1.0);
      vec2 p = a_texCoord - vec2(0.5);
      p -= u_offset * 0.5;
      p.x *= max(u_canvasAspect, 0.0001);

      float c = cos(u_rotation);
      float s = sin(u_rotation);
      p = vec2(p.x * c + p.y * s, -p.x * s + p.y * c);

      p /= max(u_scale, 0.001);

      if (u_fitMode == 2) {
        p.x /= max(u_canvasAspect, 0.0001);
      } else {
        float ratio = max(u_canvasAspect, 0.0001) / max(u_mediaAspect, 0.0001);
        float fitScale = (u_fitMode == 0) ? max(ratio, 1.0) : min(ratio, 1.0);
        p.x /= max(fitScale * u_mediaAspect, 0.0001);
        p.y /= max(fitScale, 0.0001);
      }

      p *= u_flip;
      v_uv = p + vec2(0.5);
    }
  \`;

  const FS_SRC = \`
    precision mediump float;
    varying vec2 v_uv;
    uniform sampler2D u_texture;
    uniform float u_opacity;
    uniform float u_chromaEnabled;
    uniform vec3 u_keyColor;
    uniform float u_similarity;
    uniform float u_smoothness;
    uniform float u_spill;
    uniform float u_brightness;
    uniform float u_contrast;
    uniform float u_saturation;

    vec3 rgb2ycbcr(vec3 c) {
      float y  =  0.299000 * c.r + 0.587000 * c.g + 0.114000 * c.b;
      float cb = -0.168736 * c.r - 0.331264 * c.g + 0.500000 * c.b;
      float cr =  0.500000 * c.r - 0.418688 * c.g - 0.081312 * c.b;
      return vec3(y, cb, cr);
    }

    vec3 adjustColor(vec3 col, float brightness, float contrast, float saturation) {
      col *= brightness;
      col = (col - 0.5) * contrast + 0.5;
      float luma = dot(col, vec3(0.299, 0.587, 0.114));
      col = mix(vec3(luma), col, saturation);
      return clamp(col, 0.0, 1.0);
    }

    void main() {
      if (v_uv.x < 0.0 || v_uv.x > 1.0 || v_uv.y < 0.0 || v_uv.y > 1.0) {
        gl_FragColor = vec4(0.0);
        return;
      }
      vec4 tex = texture2D(u_texture, v_uv);
      vec3 finalRgb = tex.rgb;
      float mask = 1.0;

      if (u_chromaEnabled >= 0.5) {
        vec3 texYCC = rgb2ycbcr(tex.rgb);
        vec3 keyYCC = rgb2ycbcr(u_keyColor);
        float chromaDist = length(texYCC.yz - keyYCC.yz);
        float lumDist = abs(texYCC.x - keyYCC.x);
        float dist = chromaDist + 0.25 * lumDist;
        float feather = max(u_smoothness, 0.0001);
        mask = smoothstep(u_similarity, u_similarity + feather, dist);
        float spillRange = u_similarity + feather + 0.20;
        float edgeFactor = clamp(1.0 - smoothstep(u_similarity, spillRange, dist), 0.0, 1.0);
        finalRgb = mix(tex.rgb, vec3(texYCC.x), edgeFactor * u_spill);
      }

      finalRgb = adjustColor(finalRgb, u_brightness, u_contrast, u_saturation);
      float finalAlpha = tex.a * mask * u_opacity;
      gl_FragColor = vec4(finalRgb * finalAlpha, finalAlpha);
    }
  \`;

  function hexToRgbNorm(hex) {
    const clean = (hex || "#000000").replace("#", "");
    const num = parseInt(clean.length === 3
      ? clean.split("").map((c) => c + c).join("")
      : clean, 16);
    if (Number.isNaN(num)) return [0, 0, 0];
    return [((num >> 16) & 255) / 255, ((num >> 8) & 255) / 255, (num & 255) / 255];
  }

  function applyBlendMode(gl, mode) {
    switch (mode) {
      case "add":
        gl.blendFunc(gl.ONE, gl.ONE);
        break;
      case "screen":
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR);
        break;
      case "multiply":
        gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA);
        break;
      default:
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        break;
    }
  }

  async function init() {
    const canvas = document.getElementById("wallpaper-canvas");
    const gl = canvas.getContext("webgl", { alpha: true, premultipliedAlpha: true });
    if (!gl) return;

    const pointer = { targetX: 0, targetY: 0, x: 0, y: 0 };
    window.addEventListener("pointermove", (e) => {
      const w = Math.max(window.innerWidth, 1);
      const h = Math.max(window.innerHeight, 1);
      pointer.targetX = (e.clientX / w - 0.5) * 2;
      pointer.targetY = -((e.clientY / h - 0.5) * 2);
    });

    function resize() {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.floor(window.innerWidth * dpr);
      canvas.height = Math.floor(window.innerHeight * dpr);
      gl.viewport(0, 0, canvas.width, canvas.height);
    }
    window.addEventListener("resize", resize);
    resize();

    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return s;
    };

    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VS_SRC));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FS_SRC));
    gl.linkProgram(program);
    gl.useProgram(program);

    const verts = new Float32Array([-1, -1, 0, 0, 1, -1, 1, 0, -1, 1, 0, 1, -1, 1, 0, 1, 1, -1, 1, 0, 1, 1, 1, 1]);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

    const aPos = gl.getAttribLocation(program, "a_position");
    const aTex = gl.getAttribLocation(program, "a_texCoord");
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(aTex);
    gl.vertexAttribPointer(aTex, 2, gl.FLOAT, false, 16, 8);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

    const u = {
      canvasAspect: gl.getUniformLocation(program, "u_canvasAspect"),
      mediaAspect: gl.getUniformLocation(program, "u_mediaAspect"),
      fitMode: gl.getUniformLocation(program, "u_fitMode"),
      scale: gl.getUniformLocation(program, "u_scale"),
      offset: gl.getUniformLocation(program, "u_offset"),
      rotation: gl.getUniformLocation(program, "u_rotation"),
      flip: gl.getUniformLocation(program, "u_flip"),
      texture: gl.getUniformLocation(program, "u_texture"),
      opacity: gl.getUniformLocation(program, "u_opacity"),
      chromaEnabled: gl.getUniformLocation(program, "u_chromaEnabled"),
      keyColor: gl.getUniformLocation(program, "u_keyColor"),
      similarity: gl.getUniformLocation(program, "u_similarity"),
      smoothness: gl.getUniformLocation(program, "u_smoothness"),
      spill: gl.getUniformLocation(program, "u_spill"),
      brightness: gl.getUniformLocation(program, "u_brightness"),
      contrast: gl.getUniformLocation(program, "u_contrast"),
      saturation: gl.getUniformLocation(program, "u_saturation")
    };

    const res = window.__WALLPAPER_CONFIG__
      ? null
      : await fetch("config.json");
    const config = window.__WALLPAPER_CONFIG__ || await res.json();
    const bg = hexToRgbNorm((config.canvas && config.canvas.bgColor) || "#000000");

    const activeLayers = [];
    for (const layerCfg of config.layers) {
      if (!layerCfg.asset || layerCfg.visible === false) continue;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

      const item = { cfg: layerCfg, tex, el: null, w: 1, h: 1, ready: false };
      if (layerCfg.mediaType === "video") {
        const video = document.createElement("video");
        video.src = layerCfg.asset;
        video.muted = true;
        video.loop = true;
        video.autoplay = true;
        video.playsInline = true;
        video.setAttribute("muted", "");
        video.setAttribute("playsinline", "");
        video.playbackRate = (layerCfg.transform && layerCfg.transform.playbackRate) || 1.0;
        video.onloadeddata = () => {
          item.w = video.videoWidth || 1280;
          item.h = video.videoHeight || 720;
          item.ready = true;
          video.play().catch(() => {});
        };
        video.load();
        item.el = video;
      } else {
        const img = new Image();
        img.onload = () => {
          item.w = img.naturalWidth;
          item.h = img.naturalHeight;
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
          item.ready = true;
        };
        img.src = layerCfg.asset;
        item.el = img;
      }
      activeLayers.push(item);
    }

    const fitMap = { cover: 0, contain: 1, stretch: 2 };

    function render() {
      pointer.x += (pointer.targetX - pointer.x) * 0.12;
      pointer.y += (pointer.targetY - pointer.y) * 0.12;

      gl.clearColor(bg[0], bg[1], bg[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const canvasAspect = canvas.width / Math.max(canvas.height, 1);

      for (const item of activeLayers) {
        if (!item.ready) continue;
        if (item.cfg.mediaType === "video" && item.el.readyState >= 2) {
          gl.bindTexture(gl.TEXTURE_2D, item.tex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, item.el);
        }

        const t = item.cfg.transform || {};
        const col = item.cfg.color || {};
        const c = item.cfg.chroma || {};
        const parallax = t.parallax || 0;

        applyBlendMode(gl, t.blendMode || "normal");

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, item.tex);
        gl.uniform1i(u.texture, 0);
        gl.uniform1f(u.canvasAspect, canvasAspect);
        gl.uniform1f(u.mediaAspect, item.w / Math.max(item.h, 1));
        gl.uniform1i(u.fitMode, fitMap[t.fit] ?? 0);
        gl.uniform1f(u.scale, t.scale ?? 1.0);
        gl.uniform2f(u.offset, (t.x || 0) + pointer.x * parallax, (t.y || 0) + pointer.y * parallax);
        gl.uniform1f(u.rotation, ((t.rotation || 0) * Math.PI) / 180);
        gl.uniform2f(u.flip, t.flipX ? -1.0 : 1.0, t.flipY ? -1.0 : 1.0);
        gl.uniform1f(u.opacity, t.opacity ?? 1.0);

        gl.uniform1f(u.chromaEnabled, c.enabled ? 1.0 : 0.0);
        const rgb = hexToRgbNorm(c.color || "#00ff00");
        gl.uniform3f(u.keyColor, rgb[0], rgb[1], rgb[2]);
        gl.uniform1f(u.similarity, c.similarity ?? 0.35);
        gl.uniform1f(u.smoothness, c.smoothness ?? 0.08);
        gl.uniform1f(u.spill, c.spill ?? 0.50);

        gl.uniform1f(u.brightness, col.brightness ?? 1.0);
        gl.uniform1f(u.contrast, col.contrast ?? 1.0);
        gl.uniform1f(u.saturation, col.saturation ?? 1.0);

        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }
      requestAnimationFrame(render);
    }
    requestAnimationFrame(render);
  }

  init();
})();
`;
  }

  function sanitizeFilename(name, index) {
    const clean = (name || `layer_${index}`).replace(/[^a-zA-Z0-9._-]/g, "_");
    return `layer${index}_${clean}`;
  }

  function sanitizeSlug(title) {
    const slug = (title || "layered-live-wallpaper")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return slug || "layered-live-wallpaper";
  }

  function buildConfigObject(app) {
    return {
      version: 2,
      canvas: { width: app.canvas.width, height: app.canvas.height, bgColor: app.bgColor },
      layers: []
    };
  }

  // Selalu mengembalikan Blob yang ada di memori (tidak tergantung izin file asli).
  async function getLayerBlob(layer) {
    if (layer.file instanceof Blob) return layer.file;
    if (layer.fileBytes && layer.fileBytes.length > 0) {
      return new Blob([layer.fileBytes], { type: layer.fileMime || "application/octet-stream" });
    }
    if (layer.mediaType === "image" && layer.element) {
      const cv = document.createElement("canvas");
      cv.width = layer.mediaWidth || layer.element.naturalWidth || 1;
      cv.height = layer.mediaHeight || layer.element.naturalHeight || 1;
      const ctx = cv.getContext("2d");
      if (ctx) {
        ctx.drawImage(layer.element, 0, 0);
        const blob = await new Promise((resolve) => cv.toBlob(resolve, "image/png"));
        if (blob) return blob;
      }
    }
    throw new Error(`File "${layer.fileName || layer.name}" tidak tersedia di memori. Pilih ulang file tersebut lalu ekspor kembali.`);
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error("Gagal mengonversi aset"));
      reader.readAsDataURL(blob);
    });
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  }

  function textBlob(text, type) {
    return new Blob([text], { type: type || "text/plain;charset=utf-8" });
  }

  async function collectPackageFiles(app, title) {
    const projectJson = {
      contentrating: "Everyone",
      description: "Created with Layered Live Wallpaper Builder",
      file: "index.html",
      general: {
        properties: {
          schemecolor: { order: 0, text: "ui_browse_properties_scheme_color", type: "color", value: "0 0 0" }
        }
      },
      preview: "preview.jpg",
      tags: ["Abstract"],
      title: title,
      type: "web",
      version: 1
    };

    const files = [];
    const config = buildConfigObject(app);
    for (let i = 0; i < app.layers.length; i++) {
      const layer = app.layers[i];
      let assetPath = null;
      if (layer.file || layer.element) {
        assetPath = `assets/${sanitizeFilename(layer.fileName, i)}`;
        files.push({ path: assetPath, blob: await getLayerBlob(layer) });
      }
      config.layers.push({
        id: i,
        name: layer.name,
        visible: layer.visible,
        mediaType: layer.mediaType,
        asset: assetPath,
        transform: { ...layer.transform },
        color: { ...layer.color },
        chroma: { ...layer.chroma }
      });
    }

    const preview = await app.capturePreviewBlob("image/jpeg", 0.92);
    if (preview) files.push({ path: "preview.jpg", blob: preview });

    const configText = JSON.stringify(config, null, 2);
    files.push({ path: "project.json", blob: textBlob(JSON.stringify(projectJson, null, 2)) });
    files.push({ path: "config.json", blob: textBlob(configText) });
    // config.js menghindari fetch() ke file lokal (sering diblokir CORS di file://)
    files.push({ path: "config.js", blob: textBlob("window.__WALLPAPER_CONFIG__ = " + JSON.stringify(config).replace(/<\//g, "<\\/") + ";\n") });
    files.push({ path: "index.html", blob: textBlob(generateStandaloneIndexHtml(title)) });
    files.push({ path: "player.js", blob: textBlob(generateStandalonePlayerJs()) });

    const total = files.reduce((acc, f) => acc + f.blob.size, 0);
    if (total > 0xF0000000) throw new Error("Total ukuran aset melebihi batas 4 GiB.");
    return files;
  }

  async function runExport(btnId, busyText, errPrefix, job) {
    const app = global.wallpaperApp;
    if (!app) return;
    const btn = document.getElementById(btnId);
    if (!app.layers.some((l) => Boolean(l.file || l.element))) {
      app.showError("Tambahkan minimal 1 media (foto atau video) sebelum mengekspor.");
      return;
    }
    const titleInput = document.getElementById("wallpaper-title-input");
    const title = (titleInput && titleInput.value.trim()) || "Layered Live Wallpaper";
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = busyText;
    try {
      app.clearError();
      await job(app, title);
    } catch (err) {
      app.showError(errPrefix + ": " + ((err && err.message) || err));
    } finally {
      btn.disabled = false;
      btn.textContent = originalText;
    }
  }

  const exportZip = () => runExport("export-btn", "Mengemas ZIP...", "Gagal mengekspor paket wallpaper", async (app, title) => {
    triggerDownload(await buildZipBlob(await collectPackageFiles(app, title)), `${sanitizeSlug(title)}.zip`);
  });

  // ---- Paket Scene untuk Wallpaper Engine mobile (PKGM0019) ----
  function buildTex(w, h, rgba) {
    const enc = new TextEncoder();
    const i32 = (...v) => {
      const d = new DataView(new ArrayBuffer(4 * v.length));
      v.forEach((x, i) => d.setInt32(i * 4, x, true));
      return d.buffer;
    };
    return new Blob([
      enc.encode("TEXV0005\0"), enc.encode("TEXI0001\0"),
      i32(0, 2, w, h, w, h, 0), // RGBA8888, ClampUVs, ukuran tekstur & gambar
      enc.encode("TEXB0004\0"),
      i32(1, -1, 0, 1, w, h, 0, rgba.length, rgba.length), // 1 gambar, 1 mip, tanpa LZ4
      rgba
    ]);
  }

  function hexToFloats(hex) {
    const n = parseInt((hex || "#000000").replace("#", ""), 16) || 0;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => (v / 255).toFixed(5)).join(" ");
  }

  async function collectSceneFiles(app, title) {
    const W = app.canvas.width, H = app.canvas.height;
    const files = [];
    const objects = [];
    let id = 10, hasVideo = false, hasBlend = false, anyMove = false;
    const vis = app.layers.map((_, i) => i).filter((i) => app.layers[i].element && app.layers[i].visible);
    const explicitDepth = vis.some((i) => (app.layers[i].transform.parallax || 0) > 0);
    const gs = [...new Set(vis.map((i) => app.layers[i].group))].sort();

    // Hanya 1 layer video: kemas sebagai wallpaper bertipe Video (mp4 + project.json + preview).
    if (vis.length === 1 && app.layers[vis[0]].mediaType === "video") {
      const vl = app.layers[vis[0]];
      const vname = "video." + ((vl.fileMime || "").includes("webm") ? "webm" : "mp4");
      files.push({ path: vname, blob: await getLayerBlob(vl) });
      const pv = await app.capturePreviewBlob("image/jpeg", 0.92);
      if (pv) files.push({ path: "preview.jpg", blob: pv });
      files.push({ path: "project.json", blob: textBlob(JSON.stringify({
        contentrating: "Everyone", description: "Created with Layered Live Wallpaper Builder",
        file: vname, preview: "preview.jpg", tags: [], title, type: "video", version: 1
      }, null, 2)) });
      return { files, hasVideo: false, hasBlend: false, rawVideo: true };
    }

    for (let i = 0; i < app.layers.length; i++) {
      const l = app.layers[i];
      if (!l.element || !l.visible) continue;
      if (l.mediaType === "video") hasVideo = true;
      if (l.transform.blendMode === "screen" || l.transform.blendMode === "multiply") hasBlend = true;
      const n = "layer" + i;
      const baked = app.bakeLayer(i);
      files.push({ path: `materials/${n}.tex`, blob: buildTex(baked.width, baked.height, baked.data) });
      files.push({ path: `materials/${n}.json`, blob: textBlob(JSON.stringify({ passes: [{
        blending: l.transform.blendMode === "add" ? "additive" : "translucent",
        combos: {}, cullmode: "nocull", depthtest: "disabled", depthwrite: "disabled",
        shader: "genericimage4", textures: [n]
      }] })) });
      files.push({ path: `models/${n}.json`, blob: textBlob(JSON.stringify({ autosize: true, material: `materials/${n}.json` })) });
      // Kedalaman: pakai slider Mouse Parallax bila diisi; jika tidak, preset berdasarkan urutan layer
      // (belakang diam, tengah bergerak, depan bergerak berlawanan), meniru scene Wallpaper Engine asli.
      const rank = gs.indexOf(l.group);
      let d;
      if (explicitDepth) {
        const p = (l.transform.parallax || 0) * 4;
        d = [p, p * 0.5];
      } else if (gs.length === 1) d = [1.0, 0.5];
      else if (rank === 0) d = [0, 0];
      else if (rank === gs.length - 1) d = [-0.3, -1.0];
      else d = [1.0, 0.5];
      const moving = d[0] !== 0 || d[1] !== 0;
      if (moving) anyMove = true;
      objects.push({
        id: id++, image: `models/${n}.json`, name: l.name,
        origin: `${W / 2} ${H / 2} 0`, size: `${W} ${H}`,
        scale: moving ? "1.08000 1.08000 1.00000" : "1.00000 1.00000 1.00000", // overscan agar tepi tak terlihat
        locktransforms: true,
        parallaxDepth: `${d[0].toFixed(5)} ${d[1].toFixed(5)}`
      });
    }

    const scene = {
      camera: { center: "0.00000 0.00000 -1.00000", eye: "0.00000 0.00000 0.00000", up: "0.00000 1.00000 0.00000" },
      general: {
        ambientcolor: "0.30000 0.30000 0.30000", skylightcolor: "0.30000 0.30000 0.30000",
        bloom: false, hdr: false, camerafade: true, camerapreview: true,
        cameraparallax: anyMove, cameraparallaxamount: 0.35, cameraparallaxdelay: 0.1, cameraparallaxmouseinfluence: 0.5,
        camerashake: false, clearcolor: hexToFloats(app.bgColor), clearenabled: true,
        fov: 50.0, nearz: 0.01, farz: 10000.0, zoom: 1.0, texturereduction: 0,
        orthogonalprojection: { width: W, height: H }
      },
      objects,
      version: 5
    };
    const project = {
      contentrating: "Everyone", description: "Created with Layered Live Wallpaper Builder",
      file: "scene.json",
      general: { properties: { schemecolor: { order: 0, text: "ui_browse_properties_scheme_color", type: "color", value: "0.00000 0.00000 0.00000" } } },
      preview: "preview.jpg", tags: ["Abstract"], title, type: "Scene", version: 1, visibility: "public"
    };
    const preview = await app.capturePreviewBlob("image/jpeg", 0.92);
    if (preview) files.push({ path: "preview.jpg", blob: preview });
    files.push({ path: "scene.json", blob: textBlob(JSON.stringify(scene, null, 2)) });
    files.push({ path: "project.json", blob: textBlob(JSON.stringify(project, null, 2)) });
    return { files, hasVideo, hasBlend };
  }

  const exportMpkg = () => runExport("export-mpkg-btn", "Mengemas .mpkg...", "Gagal mengekspor .mpkg", async (app, title) => {
    const { files, hasVideo, hasBlend, rawVideo } = await collectSceneFiles(app, title);
    triggerDownload(buildMpkgBlob(files, "PKGM0019"), `${sanitizeSlug(title)}.mpkg`);
    const notes = [];
    if (rawVideo) notes.push("video diekspor apa adanya sebagai wallpaper tipe Video; transformasi, warna, dan chroma key tidak ikut");
    if (hasVideo) notes.push("layer video diekspor sebagai gambar diam (Scene tidak mendukung video)");
    if (hasBlend) notes.push("blend Screen/Multiply diekspor sebagai Normal");
    if (notes.length) app.showError("Catatan .mpkg mobile: " + notes.join("; ") + ".");
  });

  const exportSingleHtml = () => runExport("export-html-btn", "Membuat HTML...", "Gagal mengekspor HTML mandiri", async (app, title) => {
    const config = buildConfigObject(app);
    for (let i = 0; i < app.layers.length; i++) {
      const layer = app.layers[i];
      const asset = (layer.file || layer.element) ? await blobToDataUrl(await getLayerBlob(layer)) : null;
      config.layers.push({
        id: i,
        name: layer.name,
        visible: layer.visible,
        mediaType: layer.mediaType,
        asset,
        transform: { ...layer.transform },
        color: { ...layer.color },
        chroma: { ...layer.chroma }
      });
    }
    const cfg = JSON.stringify(config).replace(/<\//g, "<\\/");
    const js = generateStandalonePlayerJs().replace(/<\/script/gi, "<\\/script");
    const html = generateStandaloneIndexHtml(title).replace(
      '<script src="config.js"></script>\n  <script src="player.js"></script>',
      () => `<script>window.__WALLPAPER_CONFIG__ = ${cfg};</script>\n  <script>${js}</script>`
    );
    triggerDownload(textBlob(html, "text/html;charset=utf-8"), `${sanitizeSlug(title)}.html`);
  });

  global.__WallpaperExporter = { buildZipBlob, buildMpkgBlob, buildTex };

  global.addEventListener("DOMContentLoaded", () => {
    const bind = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("click", fn);
    };
    bind("export-btn", exportZip);
    bind("export-mpkg-btn", exportMpkg);
    bind("export-html-btn", exportSingleHtml);
  });
})(window);
