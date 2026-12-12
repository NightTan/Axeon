(function () {
  function mat4Identity() {
    return new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
  }
  function mat4Mul(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        o[c * 4 + r] =
          a[0 * 4 + r] * b[c * 4 + 0] +
          a[1 * 4 + r] * b[c * 4 + 1] +
          a[2 * 4 + r] * b[c * 4 + 2] +
          a[3 * 4 + r] * b[c * 4 + 3];
      }
    }
    return o;
  }
  function mat4Perspective(fovRad, aspect, near, far) {
    const f = 1.0 / Math.tan(fovRad / 2);
    const nf = 1 / (near - far);
    return new Float32Array([
      f / aspect, 0, 0, 0,
      0, f, 0, 0,
      0, 0, (far + near) * nf, -1,
      0, 0, (2 * far * near) * nf, 0
    ]);
  }
  function mat4Translate(x, y, z) {
    const m = mat4Identity();
    m[12] = x; m[13] = y; m[14] = z;
    return m;
  }
  function mat4RotX(rad) {
    const c = Math.cos(rad), s = Math.sin(rad);
    return new Float32Array([1,0,0,0, 0,c,s,0, 0,-s,c,0, 0,0,0,1]);
  }
  function mat4RotY(rad) {
    const c = Math.cos(rad), s = Math.sin(rad);
    return new Float32Array([c,0,-s,0, 0,1,0,0, s,0,c,0, 0,0,0,1]);
  }
  function mat4RotZ(rad) {
    const c = Math.cos(rad), s = Math.sin(rad);
    return new Float32Array([c,s,0,0, -s,c,0,0, 0,0,1,0, 0,0,0,1]);
  }

  // Build Minecraft UV-mapped box (normalized to 64x64 grid -> scales cleanly to HD 128/256/512/1024)
  function buildMcBox(w, h, d, u, v, inflate = 0, pivotY = 0) {
    const hw = (w + inflate * 2) / 2;
    const hh = (h + inflate * 2) / 2;
    const hd = (d + inflate * 2) / 2;
    const y0 = -hh - pivotY;
    const y1 = hh - pivotY;

    const uv = (px, py, pw, ph) => [
      px / 64, py / 64,
      (px + pw) / 64, (py + ph) / 64
    ];

    const faces = [
      { n: [0, 0, 1], p: [[-hw, y1, hd], [hw, y1, hd], [hw, y0, hd], [-hw, y0, hd]], uv: uv(u + d, v + d, w, h) },
      { n: [0, 0, -1], p: [[hw, y1, -hd], [-hw, y1, -hd], [-hw, y0, -hd], [hw, y0, -hd]], uv: uv(u + d + w + d, v + d, w, h) },
      { n: [1, 0, 0], p: [[hw, y1, hd], [hw, y1, -hd], [hw, y0, -hd], [hw, y0, hd]], uv: uv(u + d + w, v + d, d, h) },
      { n: [-1, 0, 0], p: [[-hw, y1, -hd], [-hw, y1, hd], [-hw, y0, hd], [-hw, y0, -hd]], uv: uv(u, v + d, d, h) },
      { n: [0, 1, 0], p: [[-hw, y1, -hd], [hw, y1, -hd], [hw, y1, hd], [-hw, y1, hd]], uv: uv(u + d, v, w, d) },
      { n: [0, -1, 0], p: [[-hw, y0, hd], [hw, y0, hd], [hw, y0, -hd], [-hw, y0, -hd]], uv: uv(u + d + w, v, w, d) }
    ];

    const pos = [], norm = [], tex = [], idx = [];
    let vi = 0;
    for (const f of faces) {
      const [u0, v0, u1, v1] = f.uv;
      const uvs = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
      for (let i = 0; i < 4; i++) {
        pos.push(...f.p[i]);
        norm.push(...f.n);
        tex.push(...uvs[i]);
      }
      idx.push(vi, vi + 1, vi + 2, vi, vi + 2, vi + 3);
      vi += 4;
    }
    return {
      pos: new Float32Array(pos),
      norm: new Float32Array(norm),
      tex: new Float32Array(tex),
      idx: new Uint16Array(idx)
    };
  }

  const PART_DEFS = {
    head: [8, 8, 8, 0, 0, 0, -4],
    hat: [8, 8, 8, 32, 0, 0.45, -4],
    body: [8, 12, 4, 16, 16, 0, 0],
    jacket: [8, 12, 4, 16, 32, 0.28, 0],
    rArm: [4, 12, 4, 40, 16, 0, 4],
    rSleeve: [4, 12, 4, 40, 32, 0.28, 4],
    lArm: [4, 12, 4, 32, 48, 0, 4],
    lSleeve: [4, 12, 4, 48, 48, 0.28, 4],
    rLeg: [4, 12, 4, 0, 16, 0, 6],
    rPants: [4, 12, 4, 0, 32, 0.26, 6],
    lLeg: [4, 12, 4, 16, 48, 0, 6],
    lPants: [4, 12, 4, 0, 48, 0.26, 6]
  };

  /**
   * Lightweight WebGL Minecraft skin viewer.
   * - pause(reason) / resume(reason): rendering runs only when no pause reason is active.
   * - Auto-pauses when the document is hidden (minimized / tray) and on WebGL context loss.
   */
  class AxeonSkin3D {
    constructor(canvas, fallbackImg) {
      this.canvas = canvas;
      this.fallbackImg = fallbackImg;
      this.yaw = -0.38;
      this.pitch = 0.08;
      this.walking = true;
      this.dragging = false;
      this.lastX = 0;
      this.lastY = 0;
      this.skinReady = false;
      this.isHd = false;
      this.gl = null;
      this.rafId = 0;
      this.pauseReasons = new Set();
      this.cssW = 0;
      this.cssH = 0;
      this.lastTexUrl = '';
      this.destroyed = false;
      this.contextLost = false;
      this._lastFrameAt = 0;

      this._render = this._render.bind(this);
      this._onVisibility = () => {
        if (document.hidden) this.pause('document-hidden');
        else this.resume('document-hidden');
      };
      this._onMouseDown = (e) => {
        this.dragging = true;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
      };
      this._onMouseMove = (e) => {
        if (!this.dragging) return;
        const dx = e.clientX - this.lastX;
        const dy = e.clientY - this.lastY;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
        this.yaw += dx * 0.012;
        this.pitch = Math.max(-0.55, Math.min(0.55, this.pitch + dy * 0.009));
      };
      this._onMouseUp = () => { this.dragging = false; };
      this._onContextLost = (e) => {
        e.preventDefault();
        this.contextLost = true;
        this._stopLoop();
      };
      this._onContextRestored = () => {
        this.contextLost = false;
        this.skinReady = false;
        this.initGL();
        if (this.lastTexUrl) this.loadTextureUrl(this.lastTexUrl);
      };

      this.canvas.addEventListener('mousedown', this._onMouseDown);
      window.addEventListener('mousemove', this._onMouseMove);
      window.addEventListener('mouseup', this._onMouseUp);
      document.addEventListener('visibilitychange', this._onVisibility);
      this.canvas.addEventListener('webglcontextlost', this._onContextLost, false);
      this.canvas.addEventListener('webglcontextrestored', this._onContextRestored, false);

      // Measure the canvas via ResizeObserver instead of forcing layout every frame
      if (typeof ResizeObserver !== 'undefined') {
        this.resizeObserver = new ResizeObserver((entries) => {
          const r = entries[0] && entries[0].contentRect;
          if (r) {
            this.cssW = r.width;
            this.cssH = r.height;
          }
        });
        this.resizeObserver.observe(this.canvas);
      }
      const rect = this.canvas.getBoundingClientRect();
      this.cssW = rect.width;
      this.cssH = rect.height;

      if (document.hidden) this.pauseReasons.add('document-hidden');
      this.initGL();
    }

    get isPaused() {
      return this.pauseReasons.size > 0;
    }

    pause(reason = 'manual') {
      this.pauseReasons.add(reason);
      this._stopLoop();
    }

    resume(reason = 'manual') {
      this.pauseReasons.delete(reason);
      if (!this.isPaused) this._startLoop();
    }

    _startLoop() {
      if (this.rafId || this.destroyed || this.contextLost || !this.gl || this.isPaused) return;
      this.rafId = requestAnimationFrame(this._render);
    }

    _stopLoop() {
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = 0;
      }
    }

    initGL() {
      const gl = this.canvas.getContext('webgl', {
        alpha: true,
        antialias: true,
        premultipliedAlpha: false,
        powerPreference: 'low-power',
        preserveDrawingBuffer: false
      });
      if (!gl) return;
      this.gl = gl;

      const vsSrc = `
        attribute vec3 aPos;
        attribute vec3 aNorm;
        attribute vec2 aUv;
        uniform mat4 uMvp;
        uniform mat4 uModel;
        varying vec2 vUv;
        varying float vLight;
        void main() {
          gl_Position = uMvp * vec4(aPos, 1.0);
          vUv = aUv;
          vec3 n = normalize(mat3(uModel) * aNorm);
          vec3 lightDir = normalize(vec3(0.35, 0.72, 0.75));
          vLight = 0.68 + 0.32 * max(dot(n, lightDir), 0.0);
        }
      `;
      const fsSrc = `
        precision mediump float;
        uniform sampler2D uTex;
        varying vec2 vUv;
        varying float vLight;
        void main() {
          vec4 c = texture2D(uTex, vUv);
          if (c.a < 0.08) discard;
          gl_FragColor = vec4(c.rgb * vLight, c.a);
        }
      `;

      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        return s;
      };
      const vs = compile(gl.VERTEX_SHADER, vsSrc);
      const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      // Shaders are owned by the program after linking
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        this.gl = null;
        return;
      }
      gl.useProgram(prog);
      this.prog = prog;

      this.loc = {
        aPos: gl.getAttribLocation(prog, 'aPos'),
        aNorm: gl.getAttribLocation(prog, 'aNorm'),
        aUv: gl.getAttribLocation(prog, 'aUv'),
        uMvp: gl.getUniformLocation(prog, 'uMvp'),
        uModel: gl.getUniformLocation(prog, 'uModel'),
        uTex: gl.getUniformLocation(prog, 'uTex')
      };
      gl.enableVertexAttribArray(this.loc.aPos);
      gl.enableVertexAttribArray(this.loc.aNorm);
      gl.enableVertexAttribArray(this.loc.aUv);

      const makeMesh = (geom) => {
        const bPos = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, bPos);
        gl.bufferData(gl.ARRAY_BUFFER, geom.pos, gl.STATIC_DRAW);
        const bNorm = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, bNorm);
        gl.bufferData(gl.ARRAY_BUFFER, geom.norm, gl.STATIC_DRAW);
        const bTex = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, bTex);
        gl.bufferData(gl.ARRAY_BUFFER, geom.tex, gl.STATIC_DRAW);
        const bIdx = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, bIdx);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geom.idx, gl.STATIC_DRAW);
        return { bPos, bNorm, bTex, bIdx, count: geom.idx.length };
      };

      this.parts = {};
      for (const [key, def] of Object.entries(PART_DEFS)) {
        this.parts[key] = makeMesh(buildMcBox(...def));
      }

      this.texture = gl.createTexture();
      gl.enable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.clearColor(0, 0, 0, 0);

      this._startLoop();
    }

    loadTextureUrl(url) {
      if (!url) return;
      this.lastTexUrl = url;
      if (!this.gl) return;
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      img.onload = () => {
        if (this.destroyed || !this.gl || this.lastTexUrl !== url) return;
        // Preserve full HD resolution (64x64, 128x128, 256x256, 512x512, 1024x1024)
        const size = Math.max(64, Math.min(1024, img.width));
        const off = document.createElement('canvas');
        off.width = size;
        off.height = size;
        const ctx = off.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img, 0, 0, size, size * (img.height / img.width));

        // Legacy 2:1 skin (64x32 or 128x64) -> copy limbs to bottom half at full resolution
        if (img.height * 2 === img.width) {
          const s = size / 64;
          ctx.drawImage(off, 0, 16 * s, 16 * s, 16 * s, 16 * s, 48 * s, 16 * s, 16 * s);
          ctx.drawImage(off, 40 * s, 16 * s, 16 * s, 16 * s, 32 * s, 48 * s, 16 * s, 16 * s);
        }

        const gl = this.gl;
        this.isHd = size > 64;
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        const filter = this.isHd ? gl.LINEAR : gl.NEAREST;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, off);
        off.width = 0;
        off.height = 0;
        this.skinReady = true;
        if (this.fallbackImg) this.fallbackImg.classList.add('hidden');
        // Draw at least one frame even while paused so the new skin is visible
        if (this.isPaused) this._drawFrame(performance.now());
        else this._startLoop();
      };
      img.src = url;
    }

    loadPlayer(username) {
      const name = (username || 'MHF_Steve').trim();
      if (!this.gl) {
        if (this.fallbackImg) {
          this.fallbackImg.src = `https://mc-heads.net/body/${encodeURIComponent(name)}/180`;
          this.fallbackImg.classList.remove('hidden');
        }
        return;
      }
      this.loadTextureUrl(`https://mc-heads.net/skin/${encodeURIComponent(name)}`);
    }

    toggleWalk() {
      this.walking = !this.walking;
      return this.walking;
    }

    drawPart(mesh, projView, model) {
      const gl = this.gl;
      gl.uniformMatrix4fv(this.loc.uMvp, false, mat4Mul(projView, model));
      gl.uniformMatrix4fv(this.loc.uModel, false, model);

      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.bPos);
      gl.vertexAttribPointer(this.loc.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.bNorm);
      gl.vertexAttribPointer(this.loc.aNorm, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.bTex);
      gl.vertexAttribPointer(this.loc.aUv, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.bIdx);
      gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_SHORT, 0);
    }

    _render(now) {
      this.rafId = 0;
      if (this.destroyed || this.isPaused || this.contextLost) return;
      // Advance the idle spin by real time so pauses don't cause a jump
      const dt = this._lastFrameAt ? Math.min(0.1, (now - this._lastFrameAt) / 1000) : 0.016;
      this._lastFrameAt = now;
      if (!this.dragging) this.yaw += 0.24 * dt;
      this._drawFrame(now);
      this.rafId = requestAnimationFrame(this._render);
    }

    _drawFrame(now) {
      const gl = this.gl;
      if (!gl || !this.skinReady) return;
      if (this.cssW < 10 || this.cssH < 10) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.round(this.cssW * dpr);
      const h = Math.round(this.cssH * dpr);
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }

      gl.viewport(0, 0, w, h);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      const t = now * 0.001;
      const proj = mat4Perspective(0.56, w / h, 0.1, 200);
      const view = mat4Translate(0, 2.2, -64);
      const projView = mat4Mul(proj, view);

      const root = mat4Mul(mat4RotX(this.pitch), mat4RotY(this.yaw));
      const swing = this.walking ? Math.sin(t * 3.2) * 0.42 : Math.sin(t * 1.6) * 0.03;
      const armIdle = 0.04 + Math.sin(t * 1.8) * 0.02;

      const headM = mat4Mul(root, mat4Mul(mat4Translate(0, 6, 0), mat4RotY(Math.sin(t * 0.9) * 0.1)));
      const bodyM = root;
      const rArmM = mat4Mul(root, mat4Mul(mat4Translate(-6, 4, 0), mat4Mul(mat4RotZ(-armIdle), mat4RotX(swing))));
      const lArmM = mat4Mul(root, mat4Mul(mat4Translate(6, 4, 0), mat4Mul(mat4RotZ(armIdle), mat4RotX(-swing))));
      const rLegM = mat4Mul(root, mat4Mul(mat4Translate(-2, -6, 0), mat4RotX(-swing * 0.85)));
      const lLegM = mat4Mul(root, mat4Mul(mat4Translate(2, -6, 0), mat4RotX(swing * 0.85)));

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.uniform1i(this.loc.uTex, 0);

      const p = this.parts;
      this.drawPart(p.head, projView, headM);
      this.drawPart(p.body, projView, bodyM);
      this.drawPart(p.rArm, projView, rArmM);
      this.drawPart(p.lArm, projView, lArmM);
      this.drawPart(p.rLeg, projView, rLegM);
      this.drawPart(p.lLeg, projView, lLegM);

      this.drawPart(p.hat, projView, headM);
      this.drawPart(p.jacket, projView, bodyM);
      this.drawPart(p.rSleeve, projView, rArmM);
      this.drawPart(p.lSleeve, projView, lArmM);
      this.drawPart(p.rPants, projView, rLegM);
      this.drawPart(p.lPants, projView, lLegM);
    }

    destroy() {
      this.destroyed = true;
      this._stopLoop();
      this.canvas.removeEventListener('mousedown', this._onMouseDown);
      window.removeEventListener('mousemove', this._onMouseMove);
      window.removeEventListener('mouseup', this._onMouseUp);
      document.removeEventListener('visibilitychange', this._onVisibility);
      this.canvas.removeEventListener('webglcontextlost', this._onContextLost);
      this.canvas.removeEventListener('webglcontextrestored', this._onContextRestored);
      if (this.resizeObserver) this.resizeObserver.disconnect();
      const gl = this.gl;
      if (gl) {
        for (const m of Object.values(this.parts || {})) {
          gl.deleteBuffer(m.bPos);
          gl.deleteBuffer(m.bNorm);
          gl.deleteBuffer(m.bTex);
          gl.deleteBuffer(m.bIdx);
        }
        if (this.texture) gl.deleteTexture(this.texture);
        if (this.prog) gl.deleteProgram(this.prog);
        const lose = gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
      }
      this.gl = null;
    }
  }

  window.AxeonSkin3D = AxeonSkin3D;
})();
