(function (global) {
  "use strict";

  const VERTEX_SHADER_SRC = `
    attribute vec2 a_position;
    attribute vec2 a_texCoord;
    varying vec2 v_uv;

    uniform float u_canvasAspect;
    uniform float u_mediaAspect;
    uniform int u_fitMode; // 0 = cover, 1 = contain, 2 = stretch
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
  `;

  const FRAGMENT_SHADER_SRC = `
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
  `;

  function hexToRgbNorm(hex) {
    const clean = (hex || "#00ff00").replace("#", "");
    const num = parseInt(clean.length === 3
      ? clean.split("").map((c) => c + c).join("")
      : clean, 16);
    if (Number.isNaN(num)) return [0, 1, 0];
    return [((num >> 16) & 255) / 255, ((num >> 8) & 255) / 255, (num & 255) / 255];
  }

  function rgbToHex(r, g, b) {
    const toHex = (v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, "0").toUpperCase();
    return "#" + toHex(r) + toHex(g) + toHex(b);
  }

  function createDefaultTransform() {
    return {
      fit: "cover",
      scale: 1.0,
      x: 0.0,
      y: 0.0,
      rotation: 0,
      flipX: false,
      flipY: false,
      opacity: 1.0,
      blendMode: "normal",
      parallax: 0.0,
      playbackRate: 1.0
    };
  }

  function createDefaultColor() {
    return {
      brightness: 1.0,
      contrast: 1.0,
      saturation: 1.0
    };
  }

  function createDefaultLayerState(name, group) {
    return {
      name,
      group,
      visible: true,
      file: null,
      fileName: "",
      fileMime: "",
      fileBytes: null,
      objectUrl: null,
      mediaType: null, // "image" | "video" | null
      element: null,
      texture: null,
      mediaWidth: 0,
      mediaHeight: 0,
      transform: createDefaultTransform(),
      color: createDefaultColor(),
      chroma: {
        enabled: false, // OFF secara default saat media dimuat
        color: "#00FF00",
        similarity: 0.35,
        smoothness: 0.08,
        spill: 0.50
      }
    };
  }

  class WallpaperEngineApp {
    constructor() {
      this.canvas = document.getElementById("preview-canvas");
      this.canvasFrame = document.getElementById("canvas-frame");
      this.stageEmpty = document.getElementById("stage-empty");
      this.eyedropperHint = document.getElementById("eyedropper-hint");
      this.errorBanner = document.getElementById("error-banner");
      this.errorMessage = document.getElementById("error-message");
      this.fpsBadge = document.getElementById("fps-badge");
      this.resBadge = document.getElementById("resolution-badge");

      this.layers = [
        createDefaultLayerState("Background", 0),
        createDefaultLayerState("Midground", 1),
        createDefaultLayerState("Foreground", 2)
      ];
      this.groupNames = ["Background", "Midground", "Foreground"];
      this.activeGroup = 0;
      this.activeLayerIndex = 0;
      this.eyedropperActive = false;
      this.videosPaused = false;
      this.bgColor = "#000000";
      this.pointer = { targetX: 0, targetY: 0, x: 0, y: 0 };
      this.dragState = { active: false, startX: 0, startY: 0, origX: 0, origY: 0 };

      this.gl = null;
      this.program = null;
      this.uniforms = {};
      this.fpsCounter = { frames: 0, lastTime: performance.now() };

      this.initWebGL();
      this.bindUI();
      this.updateCanvasSize(720, 1600);
      this.syncUIFromLayer();
      this.startLoop();
    }

    showError(msg) {
      this.errorMessage.textContent = msg;
      this.errorBanner.hidden = false;
    }

    clearError() {
      this.errorBanner.hidden = true;
      this.errorMessage.textContent = "";
    }

    initWebGL() {
      const gl = this.canvas.getContext("webgl", {
        alpha: true,
        premultipliedAlpha: true,
        preserveDrawingBuffer: true
      });

      if (!gl) {
        this.showError("WebGL tidak didukung atau dinonaktifkan pada browser ini.");
        return;
      }

      this.gl = gl;

      this.canvas.addEventListener("webglcontextlost", (e) => {
        e.preventDefault();
        this.showError("Konteks WebGL terputus (memori GPU penuh atau driver direset).");
      });

      this.canvas.addEventListener("webglcontextrestored", () => {
        this.clearError();
        this.setupPipeline();
        this.rebuildLayerTextures();
      });

      this.setupPipeline();
    }

    compileShader(type, source) {
      const gl = this.gl;
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const info = gl.getShaderInfoLog(shader);
        gl.deleteShader(shader);
        throw new Error("Gagal kompilasi shader: " + info);
      }
      return shader;
    }

    setupPipeline() {
      const gl = this.gl;
      try {
        const vs = this.compileShader(gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
        const fs = this.compileShader(gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
        const program = gl.createProgram();
        gl.attachShader(program, vs);
        gl.attachShader(program, fs);
        gl.linkProgram(program);

        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
          throw new Error("Gagal link shader program: " + gl.getProgramInfoLog(program));
        }

        gl.useProgram(program);
        this.program = program;

        const vertices = new Float32Array([
          -1, -1, 0, 0,
           1, -1, 1, 0,
          -1,  1, 0, 1,
          -1,  1, 0, 1,
           1, -1, 1, 0,
           1,  1, 1, 1
        ]);

        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);

        const aPos = gl.getAttribLocation(program, "a_position");
        const aTex = gl.getAttribLocation(program, "a_texCoord");
        gl.enableVertexAttribArray(aPos);
        gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
        gl.enableVertexAttribArray(aTex);
        gl.vertexAttribPointer(aTex, 2, gl.FLOAT, false, 16, 8);

        this.uniforms = {
          u_canvasAspect: gl.getUniformLocation(program, "u_canvasAspect"),
          u_mediaAspect: gl.getUniformLocation(program, "u_mediaAspect"),
          u_fitMode: gl.getUniformLocation(program, "u_fitMode"),
          u_scale: gl.getUniformLocation(program, "u_scale"),
          u_offset: gl.getUniformLocation(program, "u_offset"),
          u_rotation: gl.getUniformLocation(program, "u_rotation"),
          u_flip: gl.getUniformLocation(program, "u_flip"),
          u_texture: gl.getUniformLocation(program, "u_texture"),
          u_opacity: gl.getUniformLocation(program, "u_opacity"),
          u_chromaEnabled: gl.getUniformLocation(program, "u_chromaEnabled"),
          u_keyColor: gl.getUniformLocation(program, "u_keyColor"),
          u_similarity: gl.getUniformLocation(program, "u_similarity"),
          u_smoothness: gl.getUniformLocation(program, "u_smoothness"),
          u_spill: gl.getUniformLocation(program, "u_spill"),
          u_brightness: gl.getUniformLocation(program, "u_brightness"),
          u_contrast: gl.getUniformLocation(program, "u_contrast"),
          u_saturation: gl.getUniformLocation(program, "u_saturation")
        };

        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      } catch (err) {
        this.showError(err.message);
      }
    }

    applyBlendMode(mode) {
      const gl = this.gl;
      if (!gl) return;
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

    createTextureForLayer(layer) {
      const gl = this.gl;
      if (!gl) return null;
      if (layer.texture) {
        gl.deleteTexture(layer.texture);
      }
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      layer.texture = tex;
      return tex;
    }

    rebuildLayerTextures() {
      this.layers.forEach((layer) => {
        if (layer.element) {
          this.createTextureForLayer(layer);
          if (layer.mediaType === "image") {
            this.uploadTexture(layer);
          }
        }
      });
    }

    uploadTexture(layer) {
      const gl = this.gl;
      if (!gl || !layer.texture || !layer.element) return;
      try {
        gl.bindTexture(gl.TEXTURE_2D, layer.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, layer.element);
        const err = gl.getError();
        if (err === gl.OUT_OF_MEMORY) {
          this.showError("Memori WebGL penuh saat memuat tekstur " + layer.fileName + ".");
        }
      } catch (e) {
        this.showError("Gagal mengunggah tekstur ke GPU: " + e.message);
      }
    }

    updateCanvasSize(width, height) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.canvasFrame.style.aspectRatio = `${width} / ${height}`;
      this.resBadge.textContent = `${width} × ${height}`;
      if (this.gl) {
        this.gl.viewport(0, 0, width, height);
      }
    }

    readWithReader(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error || new Error("FileReader gagal"));
        reader.readAsArrayBuffer(blob);
      });
    }

    // Salin isi file ke memori (Blob) per potongan 8 MB. Setelah ini ekspor tidak lagi
    // bergantung pada izin akses file asli dari picker Android.
    async readFileToMemoryBlob(file, mime) {
      const CHUNK = 8 * 1024 * 1024;
      const readSlice = (blob) =>
        (blob.arrayBuffer ? blob.arrayBuffer() : Promise.reject(new Error("no arrayBuffer")))
          .catch(() => this.readWithReader(blob));
      let parts;
      try {
        parts = [];
        for (let o = 0; o < file.size; o += CHUNK) {
          parts.push(await readSlice(file.slice(o, o + CHUNK)));
        }
      } catch (_) {
        const url = URL.createObjectURL(file);
        try {
          const res = await fetch(url);
          parts = [await res.arrayBuffer()];
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      return new Blob(parts, { type: mime });
    }

    async loadMediaFile(layerIndex, file) {
      this.clearError();
      const layer = this.layers[layerIndex];
      const ext = (file.name.split(".").pop() || "").toLowerCase();
      const imageExts = ["png", "jpg", "jpeg", "webp"];
      const videoExts = ["mp4", "webm"];

      const isImage = file.type.startsWith("image/") || imageExts.includes(ext);
      const isVideo = file.type.startsWith("video/") || videoExts.includes(ext);

      if (!isImage) {
        this.showError(`Format file "${file.name}" tidak didukung. Versi ini hanya mendukung foto (PNG, JPG, WEBP).`);
        return;
      }

      const mimeType = file.type || (isVideo ? (ext === "webm" ? "video/webm" : "video/mp4") : `image/${ext === "jpg" ? "jpeg" : ext}`);

      // Baca seluruh isi file SEKARANG, selagi izin akses masih aktif. Jika gagal, beri tahu langsung.
      let memoryBlob;
      try {
        memoryBlob = await this.readFileToMemoryBlob(file, mimeType);
      } catch (err) {
        this.showError(`File "${file.name}" tidak bisa dibaca browser (${err && err.message ? err.message : "izin ditolak"}). Salin file ke penyimpanan internal (mis. folder Download), jangan pilih dari Google Drive/cloud atau Recent, lalu pilih ulang.`);
        return;
      }

      this.clearLayerMedia(layerIndex);
      const url = URL.createObjectURL(memoryBlob);
      layer.file = memoryBlob; // Blob di memori, bukan File asli
      layer.fileName = file.name;
      layer.fileMime = mimeType;
      layer.fileBytes = null;
      layer.objectUrl = url;
      layer.visible = true;

      if (isImage) {
        const img = new Image();
        img.onload = () => {
          layer.mediaType = "image";
          layer.element = img;
          layer.mediaWidth = img.naturalWidth;
          layer.mediaHeight = img.naturalHeight;
          layer.chroma.enabled = false;
          this.createTextureForLayer(layer);
          this.uploadTexture(layer);
          this.syncUIFromLayer();
        };
        img.onerror = () => {
          this.showError(`Gagal memuat gambar "${file.name}". File mungkin rusak.`);
          this.clearLayerMedia(layerIndex);
        };
        img.src = url;
      } else {
        const video = document.createElement("video");
        video.muted = true;
        video.loop = true;
        video.autoplay = !this.videosPaused;
        video.playsInline = true;
        video.setAttribute("muted", "");
        video.setAttribute("playsinline", "");
        video.crossOrigin = "anonymous";

        if (file.type && video.canPlayType(file.type) === "") {
          this.showError(`Codec video "${file.name}" (${file.type}) tidak didukung oleh browser ini.`);
          this.clearLayerMedia(layerIndex);
          return;
        }

        video.onloadeddata = () => {
          layer.mediaType = "video";
          layer.element = video;
          layer.mediaWidth = video.videoWidth || 1280;
          layer.mediaHeight = video.videoHeight || 720;
          layer.chroma.enabled = false;
          video.playbackRate = layer.transform.playbackRate;
          this.createTextureForLayer(layer);
          if (!this.videosPaused) {
            video.play().catch(() => {});
          }
          this.syncUIFromLayer();
        };

        video.onerror = () => {
          this.showError(`Video "${file.name}" gagal diputar atau codec tidak didukung.`);
          this.clearLayerMedia(layerIndex);
        };

        video.src = url;
        video.load();
      }
    }

    clearLayerMedia(layerIndex) {
      const layer = this.layers[layerIndex];
      if (layer.element && layer.mediaType === "video") {
        layer.element.pause();
        layer.element.removeAttribute("src");
        layer.element.load();
      }
      if (layer.objectUrl) {
        URL.revokeObjectURL(layer.objectUrl);
      }
      if (layer.texture && this.gl) {
        this.gl.deleteTexture(layer.texture);
      }
      layer.file = null;
      layer.fileName = "";
      layer.fileMime = "";
      layer.fileBytes = null;
      layer.objectUrl = null;
      layer.mediaType = null;
      layer.element = null;
      layer.texture = null;
      layer.mediaWidth = 0;
      layer.mediaHeight = 0;
      layer.chroma.enabled = false;

      if (this.activeLayerIndex === layerIndex) {
        this.setEyedropperMode(false);
      }
      this.syncUIFromLayer();
    }

    setEyedropperMode(active) {
      this.eyedropperActive = active;
      this.canvas.classList.toggle("eyedropper-active", active);
      this.eyedropperHint.hidden = !active;
      const btn = document.getElementById("eyedropper-btn");
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }

    sampleCanvasPixel(clientX, clientY) {
      const gl = this.gl;
      if (!gl) return;
      const rect = this.canvas.getBoundingClientRect();
      const normX = (clientX - rect.left) / rect.width;
      const normY = (clientY - rect.top) / rect.height;
      const px = Math.max(0, Math.min(this.canvas.width - 1, Math.floor(normX * this.canvas.width)));
      const py = Math.max(0, Math.min(this.canvas.height - 1, Math.floor((1 - normY) * this.canvas.height)));

      const layer = this.layers[this.activeLayerIndex];
      if (layer.element && layer.texture) {
        const prevChroma = layer.chroma.enabled;
        const prevOpacity = layer.transform.opacity;
        const prevColor = { ...layer.color };
        const prevBlend = layer.transform.blendMode;

        layer.chroma.enabled = false;
        layer.transform.opacity = 1.0;
        layer.transform.blendMode = "normal";
        layer.color = createDefaultColor();

        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        this.drawLayer(layer);

        layer.chroma.enabled = prevChroma;
        layer.transform.opacity = prevOpacity;
        layer.transform.blendMode = prevBlend;
        layer.color = prevColor;
      } else {
        this.renderFrame();
      }

      const pixel = new Uint8Array(4);
      gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      if (pixel[3] > 0) {
        const hex = rgbToHex(pixel[0], pixel[1], pixel[2]);
        layer.chroma.color = hex;
      }
      this.setEyedropperMode(false);
      this.syncUIFromLayer();
    }

    drawLayer(layer) {
      const gl = this.gl;
      if (!gl || !this.program || !layer.element || !layer.texture || !layer.visible) return;

      if (layer.mediaType === "video" && layer.element.readyState >= 2) {
        this.uploadTexture(layer);
      }

      this.applyBlendMode(layer.transform.blendMode);

      const fitMap = { cover: 0, contain: 1, stretch: 2 };
      const canvasAspect = this.canvas.width / Math.max(this.canvas.height, 1);
      const mediaAspect = layer.mediaWidth / Math.max(layer.mediaHeight, 1);
      const parallax = layer.transform.parallax || 0;
      const ox = layer.transform.x + this.pointer.x * parallax;
      const oy = layer.transform.y + this.pointer.y * parallax;

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, layer.texture);
      gl.uniform1i(this.uniforms.u_texture, 0);

      gl.uniform1f(this.uniforms.u_canvasAspect, canvasAspect);
      gl.uniform1f(this.uniforms.u_mediaAspect, mediaAspect);
      gl.uniform1i(this.uniforms.u_fitMode, fitMap[layer.transform.fit] ?? 0);
      gl.uniform1f(this.uniforms.u_scale, layer.transform.scale);
      gl.uniform2f(this.uniforms.u_offset, ox, oy);
      gl.uniform1f(this.uniforms.u_rotation, (layer.transform.rotation * Math.PI) / 180);
      gl.uniform2f(this.uniforms.u_flip, layer.transform.flipX ? -1.0 : 1.0, layer.transform.flipY ? -1.0 : 1.0);
      gl.uniform1f(this.uniforms.u_opacity, layer.transform.opacity);

      gl.uniform1f(this.uniforms.u_chromaEnabled, layer.chroma.enabled ? 1.0 : 0.0);

      const rgb = hexToRgbNorm(layer.chroma.color);
      gl.uniform3f(this.uniforms.u_keyColor, rgb[0], rgb[1], rgb[2]);
      gl.uniform1f(this.uniforms.u_similarity, layer.chroma.similarity);
      gl.uniform1f(this.uniforms.u_smoothness, layer.chroma.smoothness);
      gl.uniform1f(this.uniforms.u_spill, layer.chroma.spill);

      gl.uniform1f(this.uniforms.u_brightness, layer.color.brightness);
      gl.uniform1f(this.uniforms.u_contrast, layer.color.contrast);
      gl.uniform1f(this.uniforms.u_saturation, layer.color.saturation);

      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    // Render 1 layer saja ke kanvas transparan lalu ambil piksel RGBA (non-premultiplied, baris atas dulu).
    bakeLayer(layerIndex) {
      const gl = this.gl;
      const layer = this.layers[layerIndex];
      const saved = { p: layer.transform.parallax, b: layer.transform.blendMode, v: layer.visible };
      layer.transform.parallax = 0;
      layer.transform.blendMode = "normal";
      layer.visible = true;
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      this.drawLayer(layer);
      layer.transform.parallax = saved.p;
      layer.transform.blendMode = saved.b;
      layer.visible = saved.v;

      const W = this.canvas.width, H = this.canvas.height;
      const buf = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      const out = new Uint8Array(W * H * 4);
      for (let y = 0; y < H; y++) {
        let s = (H - 1 - y) * W * 4;
        let d = y * W * 4;
        for (let x = 0; x < W; x++, s += 4, d += 4) {
          const a = buf[s + 3];
          if (a > 0) {
            const k = 255 / a;
            out[d] = Math.min(255, Math.round(buf[s] * k));
            out[d + 1] = Math.min(255, Math.round(buf[s + 1] * k));
            out[d + 2] = Math.min(255, Math.round(buf[s + 2] * k));
          }
          out[d + 3] = a;
        }
      }
      return { width: W, height: H, data: out };
    }

    renderFrame() {
      const gl = this.gl;
      if (!gl) return;

      // Smooth pointer interpolation for parallax
      this.pointer.x += (this.pointer.targetX - this.pointer.x) * 0.12;
      this.pointer.y += (this.pointer.targetY - this.pointer.y) * 0.12;

      const bg = hexToRgbNorm(this.bgColor);
      const hasAnyMedia = this.layers.some((l) => Boolean(l.element));
      gl.clearColor(bg[0], bg[1], bg[2], hasAnyMedia ? 1.0 : 0.0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      for (let i = 0; i < this.layers.length; i++) {
        if (this.layers[i].element && this.layers[i].visible) {
          this.drawLayer(this.layers[i]);
        }
      }
      this.stageEmpty.hidden = hasAnyMedia;
    }

    startLoop() {
      const tick = (now) => {
        this.renderFrame();
        this.fpsCounter.frames++;
        if (now - this.fpsCounter.lastTime >= 500) {
          const fps = Math.round((this.fpsCounter.frames * 1000) / (now - this.fpsCounter.lastTime));
          this.fpsBadge.textContent = `${fps} FPS WebGL`;
          this.fpsCounter.frames = 0;
          this.fpsCounter.lastTime = now;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }

    capturePreviewBlob(mimeType = "image/jpeg", quality = 0.92) {
      return new Promise((resolve) => {
        this.renderFrame();
        this.canvas.toBlob((blob) => {
          resolve(blob);
        }, mimeType, quality);
      });
    }

    addLayerToGroup(group) {
      let last = -1;
      this.layers.forEach((l, i) => { if (l.group === group) last = i; });
      const n = this.layers.filter((l) => l.group === group).length + 1;
      const idx = last + 1;
      this.layers.splice(idx, 0, createDefaultLayerState(`${this.groupNames[group]} ${n}`, group));
      this.activeLayerIndex = idx;
      return idx;
    }

    selectGroup(group) {
      const i = this.layers.findIndex((l) => l.group === group);
      if (i >= 0) this.activeLayerIndex = i;
      this.setEyedropperMode(false);
      this.syncUIFromLayer();
    }

    async addPhotos(files) {
      for (const f of files) {
        let idx = this.activeLayerIndex;
        if (this.layers[idx].element || this.layers[idx].file) idx = this.addLayerToGroup(this.activeGroup);
        await this.loadMediaFile(idx, f);
      }
    }

    removeActiveLayer() {
      const i = this.activeLayerIndex;
      const g = this.layers[i].group;
      if (this.layers.filter((l) => l.group === g).length > 1) {
        this.clearLayerMedia(i);
        this.layers.splice(i, 1);
        const gi = [];
        this.layers.forEach((l, k) => { if (l.group === g) gi.push(k); });
        this.activeLayerIndex = gi.find((k) => k >= i) ?? gi[gi.length - 1];
        this.syncUIFromLayer();
      } else {
        this.clearLayerMedia(i);
      }
    }

    renderLayerList() {
      const box = document.getElementById("layer-list");
      if (!box) return;
      box.textContent = "";
      this.layers.forEach((l, i) => {
        if (l.group !== this.activeGroup) return;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-secondary layer-item-btn" + (i === this.activeLayerIndex ? " is-active" : "");
        btn.textContent = l.element ? `${l.name}: ${l.fileName}` : `${l.name}: (kosong)`;
        btn.addEventListener("click", () => {
          this.activeLayerIndex = i;
          this.setEyedropperMode(false);
          this.syncUIFromLayer();
        });
        box.appendChild(btn);
      });
    }

    syncUIFromLayer() {
      const layer = this.layers[this.activeLayerIndex];

      // Tab per grup + daftar foto di grup aktif
      this.activeGroup = layer.group;
      for (let g = 0; g < 3; g++) {
        const cnt = this.layers.filter((l) => l.group === g && l.element).length;
        document.getElementById(`tab-${g}`).setAttribute("aria-selected", String(g === this.activeGroup));
        document.getElementById(`tab-sub-${g}`).textContent = cnt ? `${cnt} foto` : "Kosong";
      }
      this.renderLayerList();

      // Media info
      const filenameEl = document.getElementById("media-filename");
      const dimsEl = document.getElementById("media-dims");
      const typeBadge = document.getElementById("layer-type-badge");
      const clearBtn = document.getElementById("clear-media-btn");
      document.getElementById("ctrl-layer-visible").checked = layer.visible;

      if (layer.element) {
        filenameEl.textContent = layer.fileName;
        filenameEl.classList.remove("media-empty");
        dimsEl.textContent = `${layer.mediaWidth}×${layer.mediaHeight}`;
        typeBadge.textContent = layer.mediaType === "video" ? "Video" : "Foto";
        clearBtn.disabled = false;
      } else {
        filenameEl.textContent = "Belum ada file dipilih";
        filenameEl.classList.add("media-empty");
        dimsEl.textContent = "";
        typeBadge.textContent = "Kosong";
        clearBtn.disabled = this.layers.filter((l) => l.group === layer.group).length <= 1;
      }

      // Transform controls
      document.querySelectorAll(".segmented-btn").forEach((btn) => {
        btn.setAttribute("aria-pressed", String(btn.dataset.fit === layer.transform.fit));
      });

      document.getElementById("ctrl-scale").value = layer.transform.scale.toFixed(2);
      document.getElementById("val-scale").textContent = `${layer.transform.scale.toFixed(2)}×`;

      document.getElementById("ctrl-pos-x").value = layer.transform.x.toFixed(2);
      document.getElementById("val-pos-x").textContent = layer.transform.x.toFixed(2);

      document.getElementById("ctrl-pos-y").value = layer.transform.y.toFixed(2);
      document.getElementById("val-pos-y").textContent = layer.transform.y.toFixed(2);

      document.getElementById("ctrl-rotation").value = String(layer.transform.rotation);
      document.getElementById("val-rotation").textContent = `${layer.transform.rotation}°`;

      document.getElementById("ctrl-opacity").value = layer.transform.opacity.toFixed(2);
      document.getElementById("val-opacity").textContent = layer.transform.opacity.toFixed(2);

      document.getElementById("ctrl-blend-mode").value = layer.transform.blendMode;

      const flipXBtn = document.getElementById("btn-flip-x");
      const flipYBtn = document.getElementById("btn-flip-y");
      flipXBtn.classList.toggle("is-active", layer.transform.flipX);
      flipXBtn.setAttribute("aria-pressed", String(layer.transform.flipX));
      flipYBtn.classList.toggle("is-active", layer.transform.flipY);
      flipYBtn.setAttribute("aria-pressed", String(layer.transform.flipY));

      document.getElementById("ctrl-parallax").value = layer.transform.parallax.toFixed(2);
      document.getElementById("val-parallax").textContent = layer.transform.parallax.toFixed(2);

      const speedRow = document.getElementById("video-speed-row");
      speedRow.hidden = layer.mediaType !== "video";
      document.getElementById("ctrl-playback-rate").value = layer.transform.playbackRate.toFixed(2);
      document.getElementById("val-playback-rate").textContent = `${layer.transform.playbackRate.toFixed(2)}×`;

      // Color controls
      document.getElementById("ctrl-brightness").value = layer.color.brightness.toFixed(2);
      document.getElementById("val-brightness").textContent = layer.color.brightness.toFixed(2);

      document.getElementById("ctrl-contrast").value = layer.color.contrast.toFixed(2);
      document.getElementById("val-contrast").textContent = layer.color.contrast.toFixed(2);

      document.getElementById("ctrl-saturation").value = layer.color.saturation.toFixed(2);
      document.getElementById("val-saturation").textContent = layer.color.saturation.toFixed(2);

      // Chroma Key section (Image & Video)
      const chromaCard = document.getElementById("chroma-card");
      const chromaNote = document.getElementById("chroma-video-only-note");
      const chromaEnable = document.getElementById("ctrl-chroma-enable");
      const chromaParams = document.getElementById("chroma-params");

      if (layer.element) {
        chromaCard.hidden = false;
        chromaNote.hidden = true;
        chromaEnable.checked = layer.chroma.enabled;
        chromaParams.hidden = !layer.chroma.enabled;

        document.getElementById("ctrl-chroma-color").value = layer.chroma.color.toLowerCase();
        document.getElementById("val-chroma-hex").textContent = layer.chroma.color.toUpperCase();

        document.getElementById("ctrl-similarity").value = layer.chroma.similarity.toFixed(2);
        document.getElementById("val-similarity").textContent = layer.chroma.similarity.toFixed(2);

        document.getElementById("ctrl-smoothness").value = layer.chroma.smoothness.toFixed(2);
        document.getElementById("val-smoothness").textContent = layer.chroma.smoothness.toFixed(2);

        document.getElementById("ctrl-spill").value = layer.chroma.spill.toFixed(2);
        document.getElementById("val-spill").textContent = layer.chroma.spill.toFixed(2);
      } else {
        chromaCard.hidden = true;
        chromaNote.hidden = false;
        this.setEyedropperMode(false);
      }
    }

    togglePlayPause() {
      this.videosPaused = !this.videosPaused;
      const btn = document.getElementById("play-pause-btn");
      btn.textContent = this.videosPaused ? "Putar Video" : "Jeda Video";
      this.layers.forEach((layer) => {
        if (layer.mediaType === "video" && layer.element) {
          if (this.videosPaused) {
            layer.element.pause();
          } else {
            layer.element.play().catch(() => {});
          }
        }
      });
    }

    async downloadSnapshot() {
      const blob = await this.capturePreviewBlob("image/png", 1.0);
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "wallpaper-snapshot.png";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }

    bindDropzone(el) {
      el.addEventListener("dragover", (e) => {
        e.preventDefault();
        el.classList.add("drag-over");
      });
      el.addEventListener("dragleave", () => {
        el.classList.remove("drag-over");
      });
      el.addEventListener("drop", (e) => {
        e.preventDefault();
        el.classList.remove("drag-over");
        const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (file) {
          this.loadMediaFile(this.activeLayerIndex, file);
        }
      });
    }

    bindUI() {
      document.getElementById("error-dismiss").addEventListener("click", () => this.clearError());

      document.getElementById("aspect-select").addEventListener("change", (e) => {
        const [w, h] = e.target.value.split("x").map(Number);
        this.updateCanvasSize(w, h);
      });

      document.getElementById("ctrl-bg-color").addEventListener("input", (e) => {
        this.bgColor = e.target.value.toUpperCase();
      });

      document.getElementById("play-pause-btn").addEventListener("click", () => this.togglePlayPause());
      document.getElementById("snapshot-btn").addEventListener("click", () => this.downloadSnapshot());

      document.querySelectorAll(".layer-tab").forEach((tab) => {
        tab.addEventListener("click", () => {
          this.selectGroup(Number(tab.dataset.layer));
        });
      });

      const fileInput = document.getElementById("media-file-input");
      document.getElementById("choose-media-btn").addEventListener("click", () => {
        fileInput.value = "";
        fileInput.click();
      });

      fileInput.addEventListener("change", (e) => {
        const file = e.target.files[0];
        if (file) {
          this.loadMediaFile(this.activeLayerIndex, file);
        }
      });

      const addInput = document.getElementById("media-add-input");
      document.getElementById("add-photo-btn").addEventListener("click", () => {
        addInput.value = "";
        addInput.click();
      });
      addInput.addEventListener("change", (e) => {
        const list = Array.from(e.target.files || []);
        if (list.length) this.addPhotos(list);
      });

      this.bindDropzone(document.getElementById("media-dropzone"));
      this.bindDropzone(this.canvasFrame);

      document.getElementById("ctrl-layer-visible").addEventListener("change", (e) => {
        this.layers[this.activeLayerIndex].visible = e.target.checked;
        this.syncUIFromLayer();
      });

      document.getElementById("clear-media-btn").addEventListener("click", () => {
        this.removeActiveLayer();
      });

      document.querySelectorAll(".segmented-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.layers[this.activeLayerIndex].transform.fit = btn.dataset.fit;
          this.syncUIFromLayer();
        });
      });

      document.getElementById("reset-transform-btn").addEventListener("click", () => {
        const layer = this.layers[this.activeLayerIndex];
        layer.transform = createDefaultTransform();
        if (layer.mediaType === "video" && layer.element) {
          layer.element.playbackRate = 1.0;
        }
        this.syncUIFromLayer();
      });

      document.getElementById("reset-color-btn").addEventListener("click", () => {
        this.layers[this.activeLayerIndex].color = createDefaultColor();
        this.syncUIFromLayer();
      });

      const bindSlider = (id, key, targetObjName, isInt = false) => {
        document.getElementById(id).addEventListener("input", (e) => {
          const val = isInt ? parseInt(e.target.value, 10) : parseFloat(e.target.value);
          const layer = this.layers[this.activeLayerIndex];
          layer[targetObjName][key] = val;
          if (key === "playbackRate" && layer.mediaType === "video" && layer.element) {
            layer.element.playbackRate = val;
          }
          this.syncUIFromLayer();
        });
      };

      bindSlider("ctrl-scale", "scale", "transform");
      bindSlider("ctrl-pos-x", "x", "transform");
      bindSlider("ctrl-pos-y", "y", "transform");
      bindSlider("ctrl-rotation", "rotation", "transform", true);
      bindSlider("ctrl-opacity", "opacity", "transform");
      bindSlider("ctrl-parallax", "parallax", "transform");
      bindSlider("ctrl-playback-rate", "playbackRate", "transform");

      bindSlider("ctrl-brightness", "brightness", "color");
      bindSlider("ctrl-contrast", "contrast", "color");
      bindSlider("ctrl-saturation", "saturation", "color");

      document.getElementById("ctrl-blend-mode").addEventListener("change", (e) => {
        this.layers[this.activeLayerIndex].transform.blendMode = e.target.value;
        this.syncUIFromLayer();
      });

      document.getElementById("btn-flip-x").addEventListener("click", () => {
        this.layers[this.activeLayerIndex].transform.flipX = !this.layers[this.activeLayerIndex].transform.flipX;
        this.syncUIFromLayer();
      });

      document.getElementById("btn-flip-y").addEventListener("click", () => {
        this.layers[this.activeLayerIndex].transform.flipY = !this.layers[this.activeLayerIndex].transform.flipY;
        this.syncUIFromLayer();
      });

      document.getElementById("ctrl-chroma-enable").addEventListener("change", (e) => {
        this.layers[this.activeLayerIndex].chroma.enabled = e.target.checked;
        if (!e.target.checked) this.setEyedropperMode(false);
        this.syncUIFromLayer();
      });

      document.getElementById("ctrl-chroma-color").addEventListener("input", (e) => {
        this.layers[this.activeLayerIndex].chroma.color = e.target.value.toUpperCase();
        this.syncUIFromLayer();
      });

      document.getElementById("eyedropper-btn").addEventListener("click", () => {
        this.setEyedropperMode(!this.eyedropperActive);
      });

      bindSlider("ctrl-similarity", "similarity", "chroma");
      bindSlider("ctrl-smoothness", "smoothness", "chroma");
      bindSlider("ctrl-spill", "spill", "chroma");

      // Canvas interactions: eyedropper, drag to pan, wheel to zoom, pointer parallax
      this.canvas.addEventListener("click", (e) => {
        if (this.eyedropperActive) {
          this.sampleCanvasPixel(e.clientX, e.clientY);
        }
      });

      this.canvas.addEventListener("pointerdown", (e) => {
        if (this.eyedropperActive) return;
        const layer = this.layers[this.activeLayerIndex];
        if (!layer.element) return;
        this.dragState = {
          active: true,
          startX: e.clientX,
          startY: e.clientY,
          origX: layer.transform.x,
          origY: layer.transform.y
        };
        this.canvas.setPointerCapture(e.pointerId);
      });

      this.canvas.addEventListener("pointermove", (e) => {
        const rect = this.canvas.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          this.pointer.targetX = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
          this.pointer.targetY = -(((e.clientY - rect.top) / rect.height - 0.5) * 2);
        }

        if (!this.dragState.active) return;
        const dx = ((e.clientX - this.dragState.startX) / Math.max(rect.width, 1)) * 2;
        const dy = -(((e.clientY - this.dragState.startY) / Math.max(rect.height, 1)) * 2);
        const layer = this.layers[this.activeLayerIndex];
        layer.transform.x = Math.max(-1, Math.min(1, Number((this.dragState.origX + dx).toFixed(2))));
        layer.transform.y = Math.max(-1, Math.min(1, Number((this.dragState.origY + dy).toFixed(2))));
        this.syncUIFromLayer();
      });

      const endDrag = () => {
        this.dragState.active = false;
      };
      this.canvas.addEventListener("pointerup", endDrag);
      this.canvas.addEventListener("pointercancel", endDrag);
      this.canvas.addEventListener("pointerleave", () => {
        this.pointer.targetX = 0;
        this.pointer.targetY = 0;
      });

      this.canvas.addEventListener("wheel", (e) => {
        const layer = this.layers[this.activeLayerIndex];
        if (!layer.element) return;
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.05 : -0.05;
        layer.transform.scale = Math.max(0.1, Math.min(3.0, Number((layer.transform.scale + delta).toFixed(2))));
        this.syncUIFromLayer();
      }, { passive: false });
    }
  }

  global.addEventListener("DOMContentLoaded", () => {
    global.wallpaperApp = new WallpaperEngineApp();
  });
})(window);
