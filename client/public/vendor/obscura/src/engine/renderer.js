/*
 * Obscura — WebGL2 frame renderer.
 *
 * Pipeline per frame:
 *   VideoFrame → texture (zero-copy where the GPU allows)
 *   [denoise on]     the whole frame blended with the last denoised one where it hasn't
 *                    changed (FS_DENOISE, source size, ping-pong); every pass after reads that
 *   [mask in use]    the segmenter's 256×144 mask refined at 1/2 res against the frame
 *                    (joint bilateral upsampling), so its edge follows the picture's edges
 *   [background on]  bg-prep pass at 1/2 res: framed source weighted by (1 - person mask)
 *                    → halved to 1/4 and 1/8 as the blur needs → separable Gaussian passes
 *                    at that size (RGBA16F ping-pong)
 *   [smoothing on]   framed source copied at 1/4 res → one separable Gaussian pass
 *   main pass: frame → sharpen → skin smoothing → composite(person, bg / weight)
 *              → exposure/WB and portrait light in linear
 *              → highlights/shadows/contrast/saturation → 3D LUT → vignette → grain
 *
 * Skin smoothing pulls skin-coloured, low-detail pixels toward the blurred copy; eyes, brows
 * and edges differ from the blur by more than the threshold and stay sharp. Portrait light is
 * a soft gain in linear light around a point near the face, limited to the person mask.
 *
 * Weighting the blur by (1 - mask) and dividing afterwards keeps the person's
 * colour from bleeding into the blurred background (no halo around hair/shoulders).
 * Blur strength is a radius in output pixels; small ones blur at 1/2 res, large ones at
 * 1/4 or 1/8, where a few dense passes reach far without ghosting.
 * Image-space convention: (0,0) = top-left. Textures uploaded from frames/masks keep
 * row 0 at t=0; FBO textures are flipped, so they're sampled with (x, 1 - y).
 */
(() => {
  'use strict';
  const root = (globalThis.Obscura = globalThis.Obscura || {});
  if (root.Renderer) return;

  const VS = `#version 300 es
in vec2 aPos;
out vec2 vImg;
void main() {
  vImg = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

  const COMMON = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 vImg;
out vec4 outColor;
uniform vec4 uView;     // xy = size of the visible source rect (UV), zw = its top-left
uniform float uMirror;
vec2 srcUV(vec2 img) {
  vec2 p = vec2(mix(img.x, 1.0 - img.x, uMirror), img.y);
  return p * uView.xy + uView.zw;
}`;

  // The whole frame at the mask's size (source space, no framing), for FS_REFINE.
  const FS_GUIDE = `#version 300 es
precision highp float;
in vec2 vImg;
out vec4 outColor;
uniform sampler2D uSrc;
uniform vec2 uTap;          // a quarter of this pass's texel
void main() {
  vec2 t = vec2(uTap.x, -uTap.y);
  outColor = vec4((texture(uSrc, vImg + uTap).rgb + texture(uSrc, vImg - uTap).rgb
                 + texture(uSrc, vImg + t).rgb + texture(uSrc, vImg - t).rgb) * 0.25, 1.0);
}`;

  // Joint bilateral upsampling: each output pixel takes the 4×4 mask texels around it,
  // weighted by distance and by how close the frame's colour there is to its own, so the
  // edge lands where the picture changes rather than on the mask's coarse grid.
  const FS_REFINE = `${COMMON}
uniform sampler2D uSrc;
uniform sampler2D uMask;
uniform sampler2D uGuide;   // FS_GUIDE's output: rows flipped
uniform vec2 uMaskSize;
uniform float uRange;       // 1 / (2σ²) of the colour difference
void main() {
  vec2 s = srcUV(vImg);
  vec3 g = texture(uSrc, s).rgb;
  vec2 mc = s * uMaskSize - 0.5;
  vec2 base = floor(mc);
  int top = int(uMaskSize.y) - 1;
  float sum = 0.0, wsum = 0.0;
  for (int j = -1; j <= 2; j++) {
    for (int i = -1; i <= 2; i++) {
      vec2 q = clamp(base + vec2(float(i), float(j)), vec2(0.0), uMaskSize - 1.0);
      ivec2 qi = ivec2(q);
      vec2 e = q - mc;
      vec3 d = texelFetch(uGuide, ivec2(qi.x, top - qi.y), 0).rgb - g;
      float w = exp(-0.5 * dot(e, e) - uRange * dot(d, d));
      sum += w * texelFetch(uMask, qi, 0).r;
      wsum += w;
    }
  }
  outColor = vec4(sum / max(wsum, 1e-6), 0.0, 0.0, 1.0);
}`;

  const FS_BGPREP = `${COMMON}
uniform sampler2D uSrc;
uniform sampler2D uMask;    // refined mask, the size of this pass
uniform vec2 uWeightEdge;
uniform vec2 uTap;          // a quarter of this pass's texel, in image UV
void main() {
  vec2 t = vec2(uTap.x, -uTap.y);
  vec3 c = (texture(uSrc, srcUV(vImg + uTap)).rgb + texture(uSrc, srcUV(vImg - uTap)).rgb
          + texture(uSrc, srcUV(vImg + t)).rgb + texture(uSrc, srcUV(vImg - t)).rgb) * 0.25;
  // Exclude a slightly generous person region from the background average.
  float m = smoothstep(uWeightEdge.x, uWeightEdge.y, texture(uMask, vec2(vImg.x, 1.0 - vImg.y)).r);
  float w = 1.0 - m;
  outColor = vec4(c * w, w);
}`;

  // Halves the size: a centre tap and four diagonal ones, each a bilinear 2×2 average.
  const FS_DOWN = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uTex;
uniform vec2 uInvSize;      // 1 / this pass's size
uniform vec2 uHalf;         // 1 / the source's size
void main() {
  vec2 uv = gl_FragCoord.xy * uInvSize;
  vec2 t = vec2(uHalf.x, -uHalf.y);
  vec4 c = texture(uTex, uv) * 4.0;
  c += texture(uTex, uv + uHalf) + texture(uTex, uv - uHalf) + texture(uTex, uv + t) + texture(uTex, uv - t);
  outColor = c * 0.125;
}`;

  const FS_COPY = `${COMMON}
uniform sampler2D uSrc;
void main() { outColor = vec4(texture(uSrc, srcUV(vImg)).rgb, 1.0); }`;

  const FS_BLUR = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uTex;
uniform vec2 uInvSize;
uniform vec2 uDir;      // step in texels along one axis
void main() {
  vec2 uv = gl_FragCoord.xy * uInvSize;
  vec2 d = uDir * uInvSize;
  vec4 c = texture(uTex, uv) * 0.2270270270;
  c += (texture(uTex, uv + d * 1.3846153846) + texture(uTex, uv - d * 1.3846153846)) * 0.3162162162;
  c += (texture(uTex, uv + d * 3.2307692308) + texture(uTex, uv - d * 3.2307692308)) * 0.0702702703;
  outColor = c;
}`;

  // Grain reduction over time. Each pixel goes part of the way to the last denoised frame's,
  // further on the background (most of what's on screen, and what holds still) than on the
  // person. Motion is judged on 3×3 averages of both, so grain alone doesn't read as change,
  // and the old pixel is first held within the new neighbourhood's range (plus a little), so a
  // moving edge can't leave a trail. Source space, unflipped like the uploaded frame.
  const FS_DENOISE = `#version 300 es
precision highp float;
in vec2 vImg;
out vec4 outColor;
uniform sampler2D uSrc;
uniform sampler2D uHist;
uniform sampler2D uMask;
uniform vec2 uTexel;        // 1 / the frame's size
uniform float uMaskOn;
uniform vec2 uKeep;         // share of the old pixel kept: x on the background, y on the person
void main() {
  vec2 t = vec2(vImg.x, 1.0 - vImg.y);
  vec3 c = texture(uSrc, t).rgb;
  vec3 h = texture(uHist, t).rgb;
  vec2 o = uTexel * 0.5;
  vec2 o2 = vec2(o.x, -o.y);
  vec3 a0 = texture(uSrc, t + o).rgb, a1 = texture(uSrc, t - o).rgb;
  vec3 a2 = texture(uSrc, t + o2).rgb, a3 = texture(uSrc, t - o2).rgb;
  vec3 ca = (a0 + a1 + a2 + a3) * 0.25;
  vec3 ha = (texture(uHist, t + o).rgb + texture(uHist, t - o).rgb
           + texture(uHist, t + o2).rgb + texture(uHist, t - o2).rgb) * 0.25;
  vec3 lo = min(min(min(a0, a1), min(a2, a3)), c) - 0.03;
  vec3 hi = max(max(max(a0, a1), max(a2, a3)), c) + 0.03;
  h = clamp(h, lo, hi);
  float still = 1.0 - smoothstep(0.035, 0.11, abs(dot(ca - ha, vec3(0.2126, 0.7152, 0.0722))));
  float m = uMaskOn > 0.5 ? texture(uMask, t).r : 0.0;
  outColor = vec4(mix(c, h, mix(uKeep.x, uKeep.y, m) * still), 1.0);
}`;

  const FS_MAIN = `${COMMON}
uniform sampler2D uSrc;
uniform sampler2D uMask;
uniform sampler2D uBg;
uniform sampler3D uLut;
uniform sampler2D uSoft;
uniform vec2 uPix;          // source UV per output pixel
uniform vec2 uOutSize;
uniform float uBypass;
uniform float uBgOn;
uniform vec2 uMaskEdge;
uniform float uExposure, uContrast, uHighlights, uShadows, uTemp, uTint, uSaturation;
uniform float uLutMix, uLutSize;
uniform vec3 uLutMin, uLutScale;
uniform float uSharpen, uVignette, uGrain, uSeed;
uniform float uMaskOn, uSmooth, uSrcAspect;
uniform vec4 uLight;        // xy = centre (source UV), z = radius (source heights), w = intensity

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 toLin(vec3 c) { return pow(max(c, 0.0), vec3(2.2)); }
vec3 toGam(vec3 c) { return pow(max(c, 0.0), vec3(1.0 / 2.2)); }
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec2 s = srcUV(vImg);
  vec3 c = texture(uSrc, s).rgb;
  if (uBypass > 0.5) { outColor = vec4(c, 1.0); return; }

  if (uSharpen > 0.0) {
    vec3 n = texture(uSrc, s + vec2(uPix.x, 0.0)).rgb + texture(uSrc, s - vec2(uPix.x, 0.0)).rgb
           + texture(uSrc, s + vec2(0.0, uPix.y)).rgb + texture(uSrc, s - vec2(0.0, uPix.y)).rgb;
    c = clamp(c + (c - n * 0.25) * uSharpen * 2.0, 0.0, 1.0);
  }

  float m = uMaskOn > 0.5 ? smoothstep(uMaskEdge.x, uMaskEdge.y, texture(uMask, vec2(vImg.x, 1.0 - vImg.y)).r) : 1.0;

  if (uSmooth > 0.0) {
    vec3 b = texture(uSoft, vec2(vImg.x, 1.0 - vImg.y)).rgb;
    float yb = luma(b);
    float cb = dot(b, vec3(-0.1687, -0.3313, 0.5));
    float cr = dot(b, vec3(0.5, -0.4187, -0.0813));
    float skin = smoothstep(0.005, 0.035, cr) * (1.0 - smoothstep(0.17, 0.23, cr))
               * smoothstep(-0.24, -0.18, cb) * (1.0 - smoothstep(-0.01, 0.03, cb))
               * smoothstep(0.08, 0.18, yb) * (1.0 - smoothstep(0.9, 0.98, yb));
    float calm = 1.0 - smoothstep(0.06, 0.16, length(c - b));
    c = mix(c, b, uSmooth * 0.9 * skin * calm * m);
  }

  if (uBgOn > 0.5) {
    vec4 b = texture(uBg, vec2(vImg.x, 1.0 - vImg.y));
    // With little background nearby (inside an uncertain mask) the average is a few
    // texels divided up into a checkered pattern: show the frame there instead.
    vec3 bg = mix(c, b.rgb / max(b.a, 1e-4), smoothstep(0.01, 0.06, b.a));
    c = mix(bg, c, m);
  }

  // Exposure and white balance in (approximately) linear light.
  vec3 l = toLin(c) * exp2(uExposure);
  if (uLight.w > 0.0) {
    vec2 q = (s - uLight.xy) * vec2(uSrcAspect, 1.0) / uLight.z;
    l *= 1.0 + uLight.w * m * (exp(-dot(q, q)) + 0.1);
    vec3 k = max(l - 0.8, 0.0); // soft shoulder so lit skin rolls off instead of clipping
    l = min(l, vec3(0.8)) + 0.2 * (1.0 - exp(-k / 0.2));
  }
  // Full scale is strong on purpose: laptop cameras give dim, muted pictures, where a
  // gentler shift doesn't show.
  vec3 wb = vec3(1.0 + 0.44 * uTemp + 0.08 * uTint, 1.0 - 0.36 * uTint, 1.0 - 0.44 * uTemp + 0.08 * uTint);
  wb /= luma(wb);
  c = toGam(l * wb);

  float y = luma(c);
  float sh = 1.0 - smoothstep(0.0, 0.55, y);
  float hi = smoothstep(0.45, 1.0, y);
  c *= 1.0 + uShadows * 0.9 * sh + uHighlights * 0.45 * hi;
  c = (c - 0.5) * (1.0 + uContrast * 0.75) + 0.5;
  c = mix(vec3(luma(c)), c, 1.0 + uSaturation);
  c = clamp(c, 0.0, 1.0);

  if (uLutMix > 0.0) {
    vec3 u = clamp((c - uLutMin) * uLutScale, 0.0, 1.0);
    vec3 coord = u * ((uLutSize - 1.0) / uLutSize) + 0.5 / uLutSize;
    c = mix(c, texture(uLut, coord).rgb, uLutMix);
  }

  if (uVignette > 0.0) {
    vec2 q = vImg - 0.5;
    q.x *= uOutSize.x / uOutSize.y;
    float r = length(q) / length(vec2(0.5 * uOutSize.x / uOutSize.y, 0.5));
    c *= mix(1.0, 1.0 - smoothstep(0.45, 1.15, r), uVignette);
  }

  if (uGrain > 0.0) {
    float n = hash12(vImg * uOutSize + uSeed) - 0.5;
    float mid = 1.0 - abs(luma(c) * 2.0 - 1.0) * 0.6;
    c += n * uGrain * 0.14 * mid;
  }

  outColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

  const LUT_CACHE = 8;

  // ---- Blur sizes ----
  // Strength 0..1 → blur σ as a share of the output height: a light lens softness at 0
  // (2 px at 720p), an eighth of the frame at 1. Exponential, so every step of the slider
  // looks like the same change.
  const blurSigma = (strength, height) => height * 0.0028 * 45 ** strength;
  // Blur each level adds by itself (2×2 or 4×4 prep, halving, bilinear upscale), in output px².
  const LEVEL_VAR = [0.92, 3.92, 23.9];
  // σ of the 9-tap kernel at spread 1, in texels.
  const KERNEL_SIGMA = 1.66;
  // Gaussian passes (σ each, in level texels) adding up to `variance`. Each is at most
  // 1.6× the blur already there, so its spread-out taps land on smooth input (no ghosts).
  function blurSteps(variance) {
    const steps = [];
    for (let left = variance, have = 0.25; left > 0.01 && steps.length < 8;) {
      const v = Math.min(left, Math.max(2.5, 2.56 * have));
      steps.push(Math.sqrt(v));
      left -= v;
      have += v;
    }
    return steps;
  }

  class Renderer {
    constructor(canvas, width, height) {
      this.canvas = canvas;
      const gl = canvas.getContext('webgl2', {
        alpha: false, antialias: false, depth: false, stencil: false,
        premultipliedAlpha: false, preserveDrawingBuffer: false,
        powerPreference: 'high-performance', desynchronized: true,
      });
      if (!gl) throw new Error('WebGL2 is unavailable, so Auteura cannot render effects.');
      this.gl = gl;
      this.halfFloat = !!gl.getExtension('EXT_color_buffer_float') || !!gl.getExtension('EXT_color_buffer_half_float');

      this.progGuide = this._program(VS, FS_GUIDE);
      this.progRefine = this._program(VS, FS_REFINE);
      this.progBg = this._program(VS, FS_BGPREP);
      this.progDown = this._program(VS, FS_DOWN);
      this.progBlur = this._program(VS, FS_BLUR);
      this.progCopy = this._program(VS, FS_COPY);
      this.progMain = this._program(VS, FS_MAIN);
      this.progDenoise = this._program(VS, FS_DENOISE);

      this.vao = gl.createVertexArray();
      gl.bindVertexArray(this.vao);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      for (const p of [this.progGuide, this.progRefine, this.progBg, this.progDown, this.progBlur, this.progCopy, this.progMain, this.progDenoise]) {
        const loc = gl.getAttribLocation(p.prog, 'aPos');
        if (loc >= 0) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0); }
      }

      this.srcTex = this._tex2D(gl.LINEAR);
      this.maskTex = this._tex2D(gl.LINEAR);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([0]));
      this.hasMask = false;
      this.maskW = 1;
      this.maskH = 1;
      this.guides = new Map(); // mask size -> FS_GUIDE target (the studio mixes aspect ratios)
      this.guide = null;

      this.lutTextures = new Map(); // lut object (null = identity) -> texture, oldest first
      this.lut = null;
      this.setLut(null);

      this.fbos = [];
      this.dn = null; // grain reduction's two frames at the source's size, {a, b, fresh}
      this.resize(width, height);
    }

    _program(vsSrc, fsSrc) {
      const gl = this.gl;
      const sh = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) {
          throw new Error(`Shader compile failed: ${gl.getShaderInfoLog(s)}`);
        }
        return s;
      };
      const prog = gl.createProgram();
      gl.attachShader(prog, sh(gl.VERTEX_SHADER, vsSrc));
      gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fsSrc));
      gl.bindAttribLocation(prog, 0, 'aPos');
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS) && !gl.isContextLost()) {
        throw new Error(`Program link failed: ${gl.getProgramInfoLog(prog)}`);
      }
      const uniforms = {};
      const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < n; i++) {
        const info = gl.getActiveUniform(prog, i);
        uniforms[info.name] = gl.getUniformLocation(prog, info.name);
      }
      return { prog, u: uniforms };
    }

    _tex2D(filter) {
      const gl = this.gl;
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    }

    _fbo(w, h, r8 = false) {
      const gl = this.gl;
      const tex = this._tex2D(gl.LINEAR);
      if (r8) gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, null);
      else if (this.halfFloat) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE && this.halfFloat && !r8) {
        // Driver refused half-float render targets: fall back to 8-bit.
        gl.deleteFramebuffer(fb); gl.deleteTexture(tex);
        this.halfFloat = false;
        return this._fbo(w, h);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { fb, tex, w, h };
    }

    resize(width, height) {
      const gl = this.gl;
      this.width = width;
      this.height = height;
      this.canvas.width = width;
      this.canvas.height = height;
      for (const f of this.fbos) { gl.deleteFramebuffer(f.fb); gl.deleteTexture(f.tex); }
      const size = (d) => [Math.max(8, Math.round(width / d)), Math.max(8, Math.round(height / d))];
      // Blur levels at 1/2, 1/4 and 1/8 size, each a ping-pong pair.
      this.levels = [2, 4, 8].map((d) => ({ a: this._fbo(...size(d)), b: this._fbo(...size(d)) }));
      this.soft = [this._fbo(...size(4)), this._fbo(...size(4))];
      // About 2.5× the mask's 256×144 is enough for the refined edge; more only costs.
      this.maskFbo = this._fbo(...size(Math.max(2, height / 360)), true);
      this.fbos = [...this.levels.flatMap((l) => [l.a, l.b]), ...this.soft, this.maskFbo];
    }

    setMask(bytes, w, h) {
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, bytes);
      this.hasMask = true;
      this.maskW = w;
      this.maskH = h;
      const key = `${w}x${h}`;
      if (!this.guides.has(key)) this.guides.set(key, this._fbo(w, h));
      this.guide = this.guides.get(key);
    }

    clearMask() { this.hasMask = false; }

    // Uploaded LUTs stay cached by object, so switching between looks (or, in the studio,
    // between per-clip grades several times a frame) doesn't re-upload the 3D texture.
    setLut(lut) {
      const gl = this.gl;
      const key = lut || null;
      this.lut = key;
      let tex = this.lutTextures.get(key);
      if (tex) {
        this.lutTextures.delete(key);
      } else {
        tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_3D, tex);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        if (key) {
          gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, key.size, key.size, key.size, 0, gl.RGB, gl.FLOAT, key.data);
        } else {
          const id = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 1, 1, 1, 1]);
          gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, 2, 2, 2, 0, gl.RGB, gl.FLOAT, id);
        }
      }
      this.lutTextures.set(key, tex);
      this.lutTex = tex;
      for (const [k, t] of this.lutTextures) {
        if (this.lutTextures.size <= LUT_CACHE) break;
        if (k === null) continue;
        gl.deleteTexture(t);
        this.lutTextures.delete(k);
      }
    }

    _draw() { this.gl.drawArrays(this.gl.TRIANGLES, 0, 3); }

    // Grain reduction (FS_DENOISE) on the uploaded frame, bound to unit 0 in its place. Its
    // last output is the next frame's history; a new size, or a frame without it, starts over.
    // 8-bit targets keep less of the old frame: small steps there round away and stick.
    _denoise(w, h, mask) {
      const gl = this.gl;
      let dn = this.dn;
      if (!dn || dn.a.w !== w || dn.a.h !== h) {
        if (dn) for (const f of [dn.a, dn.b]) { gl.deleteFramebuffer(f.fb); gl.deleteTexture(f.tex); }
        dn = this.dn = { a: this._fbo(w, h), b: this._fbo(w, h), fresh: true };
      }
      const u = this.progDenoise.u;
      gl.useProgram(this.progDenoise.prog);
      gl.bindFramebuffer(gl.FRAMEBUFFER, dn.a.fb);
      gl.viewport(0, 0, w, h);
      gl.activeTexture(gl.TEXTURE7);
      gl.bindTexture(gl.TEXTURE_2D, dn.b.tex);
      gl.uniform1i(u.uSrc, 0);
      gl.uniform1i(u.uHist, 7);
      gl.uniform1i(u.uMask, 1);
      gl.uniform2f(u.uTexel, 1 / w, 1 / h);
      gl.uniform1f(u.uMaskOn, mask ? 1 : 0);
      const scale = dn.fresh ? 0 : this.halfFloat ? 1 : 0.7;
      gl.uniform2f(u.uKeep, 0.8 * scale, 0.55 * scale);
      this._draw();
      dn.fresh = false;
      [dn.a, dn.b] = [dn.b, dn.a];
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, dn.b.tex);
    }

    /**
     * @param {VideoFrame|TexImageSource} frame
     * @param {object} p  view:[w,h,x,y] mirror bypass bgOn blur(0..1) edge(0..1)
     *                    color{} look{lut mix} finish{} seed
     *                    optional: maskOn (mask is current), smooth(0..1),
     *                    light {x, y, r, intensity} in source UV, srcAspect,
     *                    failClosed (blur on without a mask blurs the whole frame, hard),
     *                    denoise (grain reduction over frames: live camera only, since it
     *                    needs consecutive frames of one source)
     */
    render(frame, p) {
      const gl = this.gl;
      if (gl.isContextLost()) return false;
      gl.bindVertexArray(this.vao);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
      if (p.denoise && !p.bypass) {
        const fw = frame.displayWidth || frame.videoWidth || frame.width;
        const fh = frame.displayHeight || frame.videoHeight || frame.height;
        if (fw > 0 && fh > 0) this._denoise(fw, fh, this.hasMask);
      } else if (this.dn) {
        this.dn.fresh = true;
      }

      // A live camera with blur on must never show the background sharp: until there's a
      // mask (loading, failed, a rebuilt context), the whole frame is blurred at full strength.
      const blurAll = !!(p.bgOn && p.failClosed && !this.hasMask);
      const bgOn = !!(p.bgOn && this.hasMask) || blurAll;
      const maskOn = !!(p.maskOn && this.hasMask);
      // Mask edge: softness widens the transition band around the 0.5 confidence contour,
      // and lets the refinement follow colour less closely.
      const edge = p.edge || 0;
      const soft = 0.04 + edge * 0.3;
      const edgeLo = Math.max(0.0, 0.5 - soft), edgeHi = Math.min(1.0, 0.5 + soft);

      if (blurAll) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.maskFbo.fb);
        gl.viewport(0, 0, this.maskFbo.w, this.maskFbo.h);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      } else if (bgOn || maskOn) {
        const g = this.guide;
        let u = this.progGuide.u;
        gl.useProgram(this.progGuide.prog);
        gl.bindFramebuffer(gl.FRAMEBUFFER, g.fb);
        gl.viewport(0, 0, g.w, g.h);
        gl.uniform1i(u.uSrc, 0);
        gl.uniform2f(u.uTap, 0.25 / g.w, 0.25 / g.h);
        this._draw();

        const t = this.maskFbo;
        u = this.progRefine.u;
        gl.useProgram(this.progRefine.prog);
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
        gl.viewport(0, 0, t.w, t.h);
        gl.activeTexture(gl.TEXTURE6);
        gl.bindTexture(gl.TEXTURE_2D, g.tex);
        gl.uniform1i(u.uGuide, 6);
        gl.uniform1i(u.uSrc, 0);
        gl.uniform1i(u.uMask, 1);
        gl.uniform4fv(u.uView, p.view);
        gl.uniform1f(u.uMirror, p.mirror ? 1 : 0);
        gl.uniform2f(u.uMaskSize, this.maskW, this.maskH);
        const range = 0.06 + edge * 0.14;
        gl.uniform1f(u.uRange, 1 / (2 * range * range));
        this._draw();
      }
      gl.activeTexture(gl.TEXTURE5);
      gl.bindTexture(gl.TEXTURE_2D, this.maskFbo.tex);

      if (bgOn) {
        const sigma = blurSigma(blurAll ? 1 : p.blur, this.height);
        const lv = sigma >= 16 ? 2 : sigma >= 8 ? 1 : 0;
        // Small blurs start at 1/2 size, bigger ones straight at 1/4 (4 taps make a 4×4 box).
        const top = this.levels[Math.min(lv, 1)].a;
        let u = this.progBg.u;
        gl.useProgram(this.progBg.prog);
        gl.bindFramebuffer(gl.FRAMEBUFFER, top.fb);
        gl.viewport(0, 0, top.w, top.h);
        gl.uniform1i(u.uSrc, 0);
        gl.uniform1i(u.uMask, 5);
        gl.uniform4fv(u.uView, p.view);
        gl.uniform1f(u.uMirror, p.mirror ? 1 : 0);
        gl.uniform2f(u.uWeightEdge, Math.max(0, edgeLo - 0.25), Math.max(0.05, edgeLo));
        gl.uniform2f(u.uTap, 0.25 / top.w, 0.25 / top.h);
        this._draw();

        gl.activeTexture(gl.TEXTURE2);
        u = this.progDown.u;
        gl.useProgram(this.progDown.prog);
        gl.uniform1i(u.uTex, 2);
        for (let i = 2; i <= lv; i++) {
          const from = this.levels[i - 1].a, to = this.levels[i].a;
          gl.bindFramebuffer(gl.FRAMEBUFFER, to.fb);
          gl.viewport(0, 0, to.w, to.h);
          gl.bindTexture(gl.TEXTURE_2D, from.tex);
          gl.uniform2f(u.uInvSize, 1 / to.w, 1 / to.h);
          gl.uniform2f(u.uHalf, 1 / from.w, 1 / from.h);
          this._draw();
        }

        const { a, b } = this.levels[lv];
        u = this.progBlur.u;
        gl.useProgram(this.progBlur.prog);
        gl.uniform1i(u.uTex, 2);
        gl.uniform2f(u.uInvSize, 1 / a.w, 1 / a.h);
        gl.viewport(0, 0, a.w, a.h);
        const scale = 2 ** (lv + 1);
        for (const s of blurSteps(Math.max(0, sigma * sigma - LEVEL_VAR[lv]) / (scale * scale))) {
          const spread = s / KERNEL_SIGMA;
          gl.bindFramebuffer(gl.FRAMEBUFFER, b.fb);
          gl.bindTexture(gl.TEXTURE_2D, a.tex);
          gl.uniform2f(u.uDir, spread, 0);
          this._draw();
          gl.bindFramebuffer(gl.FRAMEBUFFER, a.fb);
          gl.bindTexture(gl.TEXTURE_2D, b.tex);
          gl.uniform2f(u.uDir, 0, spread);
          this._draw();
        }
        gl.bindTexture(gl.TEXTURE_2D, a.tex);
      }

      const smooth = p.bypass ? 0 : p.smooth || 0;
      if (smooth > 0) {
        const [c, d] = this.soft;
        let u = this.progCopy.u;
        gl.useProgram(this.progCopy.prog);
        gl.bindFramebuffer(gl.FRAMEBUFFER, c.fb);
        gl.viewport(0, 0, c.w, c.h);
        gl.uniform1i(u.uSrc, 0);
        gl.uniform4fv(u.uView, p.view);
        gl.uniform1f(u.uMirror, p.mirror ? 1 : 0);
        this._draw();
        u = this.progBlur.u;
        gl.useProgram(this.progBlur.prog);
        gl.uniform1i(u.uTex, 4);
        gl.uniform2f(u.uInvSize, 1 / c.w, 1 / c.h);
        gl.activeTexture(gl.TEXTURE4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, d.fb);
        gl.bindTexture(gl.TEXTURE_2D, c.tex);
        gl.uniform2f(u.uDir, 1, 0);
        this._draw();
        gl.bindFramebuffer(gl.FRAMEBUFFER, c.fb);
        gl.bindTexture(gl.TEXTURE_2D, d.tex);
        gl.uniform2f(u.uDir, 0, 1);
        this._draw();
        gl.bindTexture(gl.TEXTURE_2D, c.tex);
      }

      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_3D, this.lutTex);

      const u = this.progMain.u;
      gl.useProgram(this.progMain.prog);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.width, this.height);
      gl.uniform1i(u.uSrc, 0);
      gl.uniform1i(u.uMask, 5);
      gl.uniform1i(u.uBg, 2);
      gl.uniform1i(u.uLut, 3);
      gl.uniform1i(u.uSoft, 4);
      gl.uniform1f(u.uMaskOn, maskOn || bgOn ? 1 : 0);
      gl.uniform1f(u.uSmooth, smooth);
      gl.uniform1f(u.uSrcAspect, p.srcAspect || 1);
      const L = maskOn && !p.bypass ? p.light : null;
      gl.uniform4f(u.uLight, L ? L.x : 0, L ? L.y : 0, L ? L.r : 1, L ? L.intensity : 0);
      gl.uniform4fv(u.uView, p.view);
      gl.uniform1f(u.uMirror, p.mirror ? 1 : 0);
      gl.uniform2f(u.uPix, p.view[0] / this.width, p.view[1] / this.height);
      gl.uniform2f(u.uOutSize, this.width, this.height);
      gl.uniform1f(u.uBypass, p.bypass ? 1 : 0);
      gl.uniform1f(u.uBgOn, bgOn ? 1 : 0);
      gl.uniform2f(u.uMaskEdge, edgeLo, edgeHi);
      const c = p.color;
      gl.uniform1f(u.uExposure, c.exposure);
      gl.uniform1f(u.uContrast, c.contrast);
      gl.uniform1f(u.uHighlights, c.highlights);
      gl.uniform1f(u.uShadows, c.shadows);
      gl.uniform1f(u.uTemp, c.temperature);
      gl.uniform1f(u.uTint, c.tint);
      gl.uniform1f(u.uSaturation, c.saturation);
      const lut = this.lut;
      gl.uniform1f(u.uLutMix, lut ? p.lutMix : 0);
      gl.uniform1f(u.uLutSize, lut ? lut.size : 2);
      const dmin = lut ? lut.domainMin : [0, 0, 0];
      const dmax = lut ? lut.domainMax : [1, 1, 1];
      gl.uniform3f(u.uLutMin, dmin[0], dmin[1], dmin[2]);
      gl.uniform3f(u.uLutScale, 1 / (dmax[0] - dmin[0] || 1), 1 / (dmax[1] - dmin[1] || 1), 1 / (dmax[2] - dmin[2] || 1));
      gl.uniform1f(u.uSharpen, p.finish.sharpen);
      gl.uniform1f(u.uVignette, p.finish.vignette);
      gl.uniform1f(u.uGrain, p.finish.grain);
      gl.uniform1f(u.uSeed, p.seed % 1000);
      this._draw();
      return true;
    }

    dispose() {
      const ext = this.gl.getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
    }
  }

  root.Renderer = Renderer;
})();
