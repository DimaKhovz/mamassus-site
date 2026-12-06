/* =====================================================================
   LATTE ART — симулятор рисования молоком по эспрессо
   ---------------------------------------------------------------------
   Как устроено:
   • Поверхность кофе — 2D-жидкость (метод «stable fluids»). Струя молока —
     источник объёма: новая жидкость растекается от точки налива и
     раздвигает то, что уже на поверхности.
   • Цвет поверхности — два поля: пена (белая) и крема (тёмная).
     – питчер высоко: молоко ныряет под крему, только осветляет её;
     – питчер низко и чашка наполовину полная: всплывает белая пена;
     – питчер двигается быстро: струя «режет» пену — остаётся коричневая
       линия. Поэтому покачивания дают листья розетты, а быстрый финальный
       штрих — «Durchziehen».
   • Считается на видеокарте (WebGL) — чётко и быстро на телефоне.
     Если WebGL нет, работает упрощённая версия на процессоре.
   • Вход в режим: питчер у чашки на экране «Кофе» + пункты меню.
   ===================================================================== */
(function () {
  'use strict';

  /* ---------------- ОБЩИЕ НАСТРОЙКИ ---------------- */
  const RB = 0.49;          // радиус жидкости в координатах симуляции (0..1)
  const RL = 0.485;         // радиус, который показываем (чуть меньше — без артефактов у стенки)
  const FILL_RATE = 0.14;   // наполнение чашки в секунду при потоке 100 %
  const START_FILL = 0.3;   // эспрессо в чашке в начале

  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const smooth = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };

  /* ---------------- МОДЕЛЬ СТРУИ ----------------
     Один раз за шаг переводим «что делает рука» в параметры для физики.
     Все размеры — в долях симуляции (0..1), y направлен вниз (как на экране). */
  // Подобранные значения; меняются только здесь
  const T = {
    A: 1.8, rs: 0.022, push: 0.25, forward: 0.0015, pushAmt: 0.5, rp: 0.045,
    foamRate: 1.2, rf: 0.014,
    cutTurn: 0, cutLo: 0.85, cutHi: 0.98, cutMin: 0.004, rcut: 0.008, cutRate: 0, pullRate: 5, line: 2.4, gap: 0.22,
    cremaT: 0.35, cremaRate: 0.08, rc: 0.05,
    Q: 0.0012, eps: 0.012, wall: 0.8, Ahigh: 0, fwd: 0.9, wigHz: 3.2, wigAmp: 0.11, damp: 0.9
  };
  function pourModel(inp, fill) {
    const active = inp.pouring && fill < 1;
    const q = active ? inp.flow : 0;
    const low = 1 - inp.height;
    const speed = Math.hypot(inp.vx, inp.vy);                  // доля чашки за кадр
    const surface = smooth(0.6, 0.15, inp.height) * smooth(0.32, 0.55, fill);
    // Когда питчер проходит самую быструю часть взмаха, струя на миг уходит под крему —
    // остаётся коричневая точка; растекание вытягивает её в тонкую дугу между «листьями».
    // inp.env — недавняя максимальная скорость (огибающая), так порог подстраивается под руку.
    const rel = inp.env > 0 ? speed / inp.env : 0;
    const wig = smooth(T.cutMin, T.cutMin * 2, inp.env || 0); // рука действительно качает
    const cut = (T.cutTurn ? 1 - smooth(T.cutLo, T.cutHi, rel) : smooth(T.cutLo, T.cutHi, rel)) * wig;
    // приподнятый питчер в движении «протягивает» тонкую линию сквозь пену
    const pull = smooth(0.25, 0.6, inp.height) * smooth(T.cutMin, T.cutMin * 2.5, speed);
    const white = surface * (1 - cut * Math.min(1, T.cutRate)), cutAmt = surface * cut * T.cutRate + pull * T.pullRate;
    return {
      active: q > 0, q, x: inp.x, y: inp.y,
      A: q * T.A * (0.35 + 0.65 * low),
      Q: q * T.Q * low,                    // растекание по поверхности от струи (низкий питчер)    // сила источника (1/кадр); высоко — молоко уходит вглубь
      rs: T.rs,                            // радиус источника
      pushX: inp.vx * T.push,              // струю тянет за питчером
      pushY: inp.vy * T.push - T.forward * low, // и немного «от себя» (вверх)
      pushAmt: q * (0.3 + 0.7 * low) * T.pushAmt,
      rp: T.rp,
      white, cutAmt, h: (inp.h || 0) * Math.PI / 8, foamRate: q * T.foamRate, rf: T.rf, rcut: T.rcut,
      cremaT: T.cremaT, cremaRate: q * T.cremaRate, rc: T.rc
    };
  }

  /* =====================================================================
     ВАРИАНТ 1 — WebGL
     ===================================================================== */
  const VS = `
    precision highp float;
    attribute vec2 aPos;
    uniform vec2 uTexel;
    varying vec2 vUv, vL, vR, vT, vB;
    void main() {
      vUv = aPos * 0.5 + 0.5;
      vL = vUv - vec2(uTexel.x, 0.0); vR = vUv + vec2(uTexel.x, 0.0);
      vT = vUv + vec2(0.0, uTexel.y); vB = vUv - vec2(0.0, uTexel.y);
      gl_Position = vec4(aPos, 0.0, 1.0);
    }`;
  const HEAD = `precision highp float; precision highp sampler2D;
    varying vec2 vUv, vL, vR, vT, vB;
    const float RB = ${RB.toFixed(3)};
    float inside(vec2 p) { return step(length(p - 0.5), RB); }
  `;
  const FS = {
    clear: HEAD + `uniform vec4 uValue; void main() { gl_FragColor = uValue; }`,
    advect: HEAD + `
      uniform sampler2D uVel, uSrc; uniform float uDt, uSimRes, uMask;
      void main() {
        vec2 v = texture2D(uVel, vUv).xy;
        vec4 r = texture2D(uSrc, vUv - v * uDt / uSimRes);
        if (uMask > 0.0) r *= uMask * inside(vUv);
        gl_FragColor = r;
      }`,
    push: HEAD + `
      uniform sampler2D uVel; uniform vec2 uPt, uPush; uniform float uR2, uAmt;
      void main() {
        vec2 v = texture2D(uVel, vUv).xy;
        vec2 o = vUv - uPt;
        v += (uPush - v) * min(1.0, exp(-dot(o, o) / uR2) * uAmt);
        gl_FragColor = vec4(v * inside(vUv), 0.0, 1.0);
      }`,
    divergence: HEAD + `
      uniform sampler2D uVel; uniform vec2 uPt; uniform float uR2, uA, uMean;
      void main() {
        float L = texture2D(uVel, vL).x * inside(vL), R = texture2D(uVel, vR).x * inside(vR);
        float T = texture2D(uVel, vT).y * inside(vT), B = texture2D(uVel, vB).y * inside(vB);
        vec2 o = vUv - uPt;
        float src = uA * exp(-dot(o, o) / uR2) - uMean;
        gl_FragColor = vec4((0.5 * (R - L + T - B) - src) * inside(vUv), 0.0, 0.0, 1.0);
      }`,
    pressure: HEAD + `
      uniform sampler2D uP, uDiv;
      void main() {
        float c = texture2D(uP, vUv).x;
        float L = mix(c, texture2D(uP, vL).x, inside(vL)), R = mix(c, texture2D(uP, vR).x, inside(vR));
        float T = mix(c, texture2D(uP, vT).x, inside(vT)), B = mix(c, texture2D(uP, vB).x, inside(vB));
        gl_FragColor = vec4((L + R + T + B - texture2D(uDiv, vUv).x) * 0.25 * inside(vUv), 0.0, 0.0, 1.0);
      }`,
    gradient: HEAD + `
      uniform sampler2D uP, uVel;
      void main() {
        float c = texture2D(uP, vUv).x;
        float L = mix(c, texture2D(uP, vL).x, inside(vL)), R = mix(c, texture2D(uP, vR).x, inside(vR));
        float T = mix(c, texture2D(uP, vT).x, inside(vT)), B = mix(c, texture2D(uP, vB).x, inside(vB));
        vec2 v = texture2D(uVel, vUv).xy - 0.5 * vec2(R - L, T - B);
        gl_FragColor = vec4(v * inside(vUv), 0.0, 1.0);
      }`,
    advectDye: HEAD + `
      uniform sampler2D uVel, uSrc; uniform vec2 uPt; uniform float uQ, uEps2, uDt, uSimRes, uWall, uFwd;
      void main() {
        vec2 v = texture2D(uVel, vUv).xy / uSimRes;
        // поверхность растекается от струи во все стороны (поток от точечного источника),
        // у стенки радиальная скорость гаснет — пена там копится
        vec2 d = vUv - uPt; float dl = max(length(d), 1e-4);
        // струя бьёт «от себя»: вперёд (к дальнему краю) течёт сильнее, назад — слабее
        vec2 vs = uQ * d / (dot(d, d) + uEps2) * (1.0 + uFwd * d.y / dl);
        vec2 c = vUv - 0.5; float r = length(c) / RB; vec2 n = c / max(length(c), 1e-4);
        vs -= n * max(dot(vs, n), 0.0) * smoothstep(uWall, 1.0, r);
        gl_FragColor = texture2D(uSrc, vUv - (v + vs) * uDt);
      }`,
    deposit: HEAD + `
      uniform sampler2D uDye; uniform vec2 uPt, uPrev;
      uniform float uRf2, uWhite, uCut, uRcut2, uFoamRate, uRc2, uCremaT, uCremaRate, uH;
      void main() {
        vec4 d = texture2D(uDye, vUv);
        vec2 o = vUv - uPt; float e = dot(o, o);
        float w = min(1.0, uFoamRate * uWhite * exp(-e / uRf2));
        d.r += (1.0 - d.r) * w;
        // «время» в полувзмахах: из его изолиний потом рисуются линии между листиками
        // фаза хранится как (cos, sin) — так её можно спокойно интерполировать
        d.ba = mix(d.ba, vec2(cos(uH), sin(uH)), min(1.0, w * 3.0));
        // прорезь — вдоль всего отрезка, пройденного за кадр, чтобы линия была сплошной
        vec2 sg = uPt - uPrev; float tt = clamp(dot(vUv - uPrev, sg) / max(dot(sg, sg), 1e-8), 0.0, 1.0);
        vec2 os = vUv - uPrev - sg * tt;
        d.r -= d.r * min(1.0, uFoamRate * uCut * exp(-dot(os, os) / uRcut2));
        d.g += (uCremaT - d.g) * min(1.0, uCremaRate * exp(-e / uRc2));
        gl_FragColor = d;
      }`,
    display: HEAD + `
      uniform sampler2D uDye; uniform vec2 uRes, uCenter; uniform float uRad;
      uniform vec3 uStream; uniform float uStreamOn, uLine, uGap;
      const float RL = ${RL.toFixed(3)};
      // разность фаз относительно a0, в (-π, π]
      float ang(vec2 v, float a0) { float a = atan(v.y, v.x) - a0; return a - 6.2831853 * floor((a + 3.1415927) / 6.2831853); }
      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float noise(vec2 p) {
        vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
      }
      void main() {
        vec2 px = vUv * uRes;
        vec2 q = (px - uCenter) / uRad;
        float r = length(q);
        if (r > 1.0) { gl_FragColor = vec4(0.0); return; }
        vec2 suv = 0.5 + q * RL;
        vec4 d = texture2D(uDye, suv);
        float f = d.r, c = d.g;
        // линии между листиками: изолинии «времени» b на целых полувзмахах
        float tx = 1.0 / 512.0;
        float a0 = atan(d.a, d.b);
        float ax = ang(texture2D(uDye, suv + vec2(tx, 0.0)).ba, a0) - ang(texture2D(uDye, suv - vec2(tx, 0.0)).ba, a0);
        float ay = ang(texture2D(uDye, suv + vec2(0.0, tx)).ba, a0) - ang(texture2D(uDye, suv - vec2(0.0, tx)).ba, a0);
        // фаза делает оборот за 8 взмахов; линия — на каждом целом взмахе
        const float K = 1.2732395;                              // 8 / 2π
        float g = 0.5 * length(vec2(ax, ay)) * K + 1e-5;        // изменение «номера взмаха» на тексель
        float hv = a0 * K;
        float dist = abs(fract(hv + 0.5) - 0.5) / g;            // в текселях до ближайшей линии
        // ширина коричневой прорези — доля шага между листиками (uGap), но не тоньше uLine текселей
        float hw = max(uGap * 0.5 / g, uLine * 0.5) * smoothstep(0.3, 0.1, g); // где линии слишком густые — не рисуем
        float ln = (1.0 - smoothstep(hw, hw + 1.0, dist)) * smoothstep(0.01, 0.05, length(d.ba));
        f *= 1.0 - ln;
        float n = noise(suv * 34.0) * 0.6 + noise(suv * 90.0) * 0.4 - 0.5;
        // крема: от светлой (молочной) к тёмной, пятнистая, темнее у стенок
        vec3 col = mix(vec3(0.74, 0.53, 0.35), vec3(0.42, 0.21, 0.09), c);
        col += n * 0.10 * c;
        col *= 1.0 - smoothstep(0.55, 1.0, r) * 0.30 * c;
        // мягкий светлый ореол вокруг пены и сама пена с чёткой кромкой
        col = mix(col, vec3(0.78, 0.60, 0.44), smoothstep(0.12, 0.33, f) * 0.22);
        vec3 foam = vec3(0.99, 0.965, 0.925) - (1.0 - smoothstep(0.40, 0.85, f)) * vec3(0.03, 0.045, 0.06);
        col = mix(col, foam, smoothstep(0.33, 0.40, f));
        // объём: блик сверху-слева, тень у края
        col += 0.05 * (1.0 - smoothstep(0.0, 0.8, length(q - vec2(-0.35, 0.4))));
        col *= 1.0 - 0.16 * smoothstep(0.78, 1.0, r);
        // струя молока / курсор
        if (uStream.z > 0.0) {
          float ds = length(px - uStream.xy);
          if (uStreamOn > 0.5) col = mix(col, vec3(1.0, 0.985, 0.955), (1.0 - smoothstep(uStream.z - 1.0, uStream.z + 1.0, ds)) * 0.95);
          else col = mix(col, vec3(1.0), (1.0 - smoothstep(0.8, 2.0, abs(ds - uStream.z))) * 0.7);
        }
        gl_FragColor = vec4(col, 1.0 - smoothstep(1.0 - 1.5 / uRad, 1.0, r));
      }`
  };

  class GpuSim {
    constructor(canvas) {
      const opts = { alpha: true, premultipliedAlpha: false, antialias: false, depth: false, stencil: false };
      let gl = canvas.getContext('webgl2', opts);
      const gl2 = !!gl;
      if (!gl) gl = canvas.getContext('webgl', opts) || canvas.getContext('experimental-webgl', opts);
      if (!gl) throw new Error('no webgl');
      this.gl = gl; this.canvas = canvas;

      // формат текстур: половинная точность с линейной фильтрацией
      let type, ifmt, fmt;
      if (gl2) {
        gl.getExtension('EXT_color_buffer_float');
        gl.getExtension('EXT_color_buffer_half_float');
        type = gl.HALF_FLOAT; ifmt = gl.RGBA16F; fmt = gl.RGBA;
      } else {
        const hf = gl.getExtension('OES_texture_half_float');
        if (!hf || !gl.getExtension('OES_texture_half_float_linear')) throw new Error('no half float');
        type = hf.HALF_FLOAT_OES; ifmt = gl.RGBA; fmt = gl.RGBA;
      }
      this.fmt = { type, ifmt, fmt };

      this.SIM = 128; this.DYE = 512;
      this.vel = this.dbl(this.SIM); this.p = this.dbl(this.SIM);
      this.div = this.fbo(this.SIM); this.dye = this.dbl(this.DYE);

      // проверка, что в такие текстуры можно рисовать
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.div.fb);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('fbo incomplete');

      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

      this.prog = {};
      for (const k in FS) this.prog[k] = this.program(FS[k]);
      this.reset();
    }

    program(fsrc) {
      const gl = this.gl;
      const sh = (t, s) => {
        const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o);
        if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o));
        return o;
      };
      const p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fsrc));
      gl.bindAttribLocation(p, 0, 'aPos');
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      const u = {};
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(p, i).name; u[name] = gl.getUniformLocation(p, name); }
      return { p, u };
    }

    fbo(size) {
      const gl = this.gl, { type, ifmt, fmt } = this.fmt;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, size, size, 0, fmt, type, null);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return { tex, fb, size };
    }
    dbl(size) {
      const o = { read: this.fbo(size), write: this.fbo(size), swap() { const t = o.read; o.read = o.write; o.write = t; } };
      return o;
    }

    // запуск шейдера: uniforms — числа / массивы / текстуры {tex}
    run(name, target, uni) {
      const gl = this.gl, pr = this.prog[name];
      gl.useProgram(pr.p);
      let unit = 0;
      const size = target ? target.size : null;
      if (pr.u.uTexel) gl.uniform2f(pr.u.uTexel, 1 / (size || this.SIM), 1 / (size || this.SIM));
      for (const k in uni) {
        const loc = pr.u[k], v = uni[k];
        if (!loc) continue;
        if (v && v.tex) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, v.tex); gl.uniform1i(loc, unit++); }
        else if (typeof v === 'number') gl.uniform1f(loc, v);
        else if (v.length === 2) gl.uniform2f(loc, v[0], v[1]);
        else if (v.length === 3) gl.uniform3f(loc, v[0], v[1], v[2]);
        else gl.uniform4f(loc, v[0], v[1], v[2], v[3]);
      }
      if (target) { gl.bindFramebuffer(gl.FRAMEBUFFER, target.fb); gl.viewport(0, 0, target.size, target.size); }
      else { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight); }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    reset() {
      for (const t of [this.vel.read, this.vel.write, this.p.read, this.p.write, this.div]) this.run('clear', t, { uValue: [0, 0, 0, 1] });
      for (const t of [this.dye.read, this.dye.write]) this.run('clear', t, { uValue: [0, 1, 0, 0] });
      this.fill = START_FILL;
    }

    step(inp, dt) {
      const m = pourModel(inp, this.fill);
      const S = this.SIM;
      const pt = [m.x, 1 - m.y]; // в текстурах y смотрит вверх

      if (m.active) {
        this.run('push', this.vel.write, {
          uVel: this.vel.read, uPt: pt, uR2: m.rp * m.rp,
          uPush: [m.pushX * S, -m.pushY * S], uAmt: Math.min(1, m.pushAmt * dt)
        });
        this.vel.swap();
      }
      this.run('advect', this.vel.write, { uVel: this.vel.read, uSrc: this.vel.read, uDt: dt, uSimRes: S, uMask: Math.pow(T.damp, dt) });
      this.vel.swap();

      // источник в ячейках: интеграл гауссианы / площадь круга = A·rs²/RB²
      const rsC = m.rs * S;
      this.run('divergence', this.div, {
        uVel: this.vel.read, uPt: pt, uR2: m.rs * m.rs,
        // на GPU растекание считает поток от источника в advectDye, объёмный источник ослаблен (Ahigh)
        uA: m.active ? m.A * T.Ahigh : 0, uMean: m.active ? m.A * T.Ahigh * (rsC * rsC) / (RB * S * RB * S) : 0
      });
      for (let i = 0; i < 24; i++) {
        this.run('pressure', this.p.write, { uP: this.p.read, uDiv: this.div });
        this.p.swap();
      }
      this.run('gradient', this.vel.write, { uP: this.p.read, uVel: this.vel.read });
      this.vel.swap();

      this.run('advectDye', this.dye.write, {
        uVel: this.vel.read, uSrc: this.dye.read, uDt: dt, uSimRes: S, uPt: pt,
        uQ: m.active ? m.Q : 0, uEps2: T.eps * T.eps, uWall: T.wall, uFwd: T.fwd
      });
      this.dye.swap();

      if (m.active) {
        this.run('deposit', this.dye.write, {
          uDye: this.dye.read, uPt: pt, uPrev: this.prevPt && this.prevActive ? this.prevPt : pt,
          uRf2: m.rf * m.rf, uWhite: m.white, uCut: m.cutAmt, uRcut2: m.rcut * m.rcut, uFoamRate: Math.min(1, m.foamRate * dt),
          uRc2: m.rc * m.rc, uCremaT: m.cremaT, uCremaRate: Math.min(1, m.cremaRate * dt), uH: m.h
        });
        this.dye.swap();
        this.fill = Math.min(1, this.fill + m.q * dt * FILL_RATE / 60);
      }
      this.prevPt = pt; this.prevActive = m.active;
    }

    // L — геометрия чашки (CSS-пиксели), stream — точка струи
    render(L, stream, pouring, flow) {
      const gl = this.gl, dpr = this.canvas.width / Math.max(1, this.canvas.clientWidth);
      const H = this.canvas.height;
      let st = [0, 0, 0];
      if (stream) {
        const sx = L.cx + (stream.x - 0.5) * L.sim * 2, sy = L.cy + (stream.y - 0.5) * L.sim * 2;
        st = [sx * dpr, H - sy * dpr, (pouring ? 3 + flow * 4 : 12) * dpr];
      }
      this.run('display', null, {
        uDye: this.dye.read, uRes: [this.canvas.width, H],
        uCenter: [L.cx * dpr, H - L.cy * dpr], uRad: L.liquid * dpr,
        uStream: st, uStreamOn: pouring ? 1 : 0, uLine: T.line, uGap: T.gap
      });
    }
  }

  /* =====================================================================
     ВАРИАНТ 2 — на процессоре (если WebGL недоступен)
     ===================================================================== */
  const N = 80, M = 160, ITER = 18;
  class CpuSim {
    constructor() {
      const S = N * N, D = M * M;
      this.u = new Float32Array(S); this.v = new Float32Array(S);
      this.u0 = new Float32Array(S); this.v0 = new Float32Array(S);
      this.p = new Float32Array(S); this.div = new Float32Array(S); this.src = new Float32Array(S);
      this.solid = new Uint8Array(S);
      const c = (N - 1) / 2, R = RB * N;
      const fl = [];
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
        const k = j * N + i;
        this.solid[k] = (i === 0 || j === 0 || i === N - 1 || j === N - 1 || Math.hypot(i - c, j - c) > R) ? 1 : 0;
        if (!this.solid[k]) fl.push(k);
      }
      this.fluid = Int32Array.from(fl);
      this.nb = new Int32Array(fl.length * 4);
      fl.forEach((k, n) => {
        const sd = this.solid;
        this.nb[n * 4] = sd[k - 1] ? k : k - 1; this.nb[n * 4 + 1] = sd[k + 1] ? k : k + 1;
        this.nb[n * 4 + 2] = sd[k - N] ? k : k - N; this.nb[n * 4 + 3] = sd[k + N] ? k : k + N;
      });
      const dl = [], cc = M / 2, rr = RB * M;
      for (let j = 0; j < M; j++) for (let i = 0; i < M; i++) if (Math.hypot(i + 0.5 - cc, j + 0.5 - cc) < rr) dl.push(j * M + i);
      this.dyeIn = Int32Array.from(dl);
      this.f = new Float32Array(D); this.c = new Float32Array(D);
      this.f0 = new Float32Array(D); this.c0 = new Float32Array(D);
      this.reset();
    }
    reset() {
      this.u.fill(0); this.v.fill(0); this.p.fill(0);
      this.f.fill(0); this.c.fill(1);
      this.fill = START_FILL;
    }
    step(inp, dt) {
      const m = pourModel(inp, this.fill);
      const { u, v, u0, v0, solid, src, fluid: fl, nb, p, div } = this;
      src.fill(0);
      if (m.active) {
        const gx = m.x * N - 0.5, gy = m.y * N - 0.5;
        const rs = m.rs * N, rp = m.rp * N, ri = Math.ceil(rp * 2.5);
        let sum = 0;
        const amt = Math.min(1, m.pushAmt * dt), px = m.pushX * N, py = m.pushY * N;
        for (let j = Math.max(1, (gy - ri) | 0); j <= Math.min(N - 2, (gy + ri) | 0); j++) {
          for (let i = Math.max(1, (gx - ri) | 0); i <= Math.min(N - 2, (gx + ri) | 0); i++) {
            const k = j * N + i;
            if (solid[k]) continue;
            const d2 = (i - gx) * (i - gx) + (j - gy) * (j - gy);
            const g = m.A * Math.exp(-d2 / (rs * rs));
            src[k] = g; sum += g;
            const w = Math.min(1, Math.exp(-d2 / (rp * rp)) * amt);
            u[k] += (px - u[k]) * w; v[k] += (py - v[k]) * w;
          }
        }
        const mean = sum / fl.length;
        for (let n = 0; n < fl.length; n++) src[fl[n]] -= mean;
      }
      // перенос скоростей
      u0.set(u); v0.set(v);
      const damp = Math.pow(0.993, dt);
      for (let n = 0; n < fl.length; n++) {
        const k = fl[n], i = k % N, j = (k / N) | 0;
        let x = i - u0[k] * dt, y = j - v0[k] * dt;
        x = clamp(x, 0, N - 1.001); y = clamp(y, 0, N - 1.001);
        const xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi, b = yi * N + xi;
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        u[k] = (u0[b] * w00 + u0[b + 1] * w10 + u0[b + N] * w01 + u0[b + N + 1] * w11) * damp;
        v[k] = (v0[b] * w00 + v0[b + 1] * w10 + v0[b + N] * w01 + v0[b + N + 1] * w11) * damp;
      }
      // проекция
      for (let n = 0; n < fl.length; n++) {
        const k = fl[n];
        div[k] = 0.5 * ((solid[k + 1] ? 0 : u[k + 1]) - (solid[k - 1] ? 0 : u[k - 1]) + (solid[k + N] ? 0 : v[k + N]) - (solid[k - N] ? 0 : v[k - N])) - src[k];
      }
      for (let it = 0; it < ITER; it++) {
        for (let n = 0, q = 0; n < fl.length; n++, q += 4) p[fl[n]] = (p[nb[q]] + p[nb[q + 1]] + p[nb[q + 2]] + p[nb[q + 3]] - div[fl[n]]) * 0.25;
      }
      for (let n = 0, q = 0; n < fl.length; n++, q += 4) {
        const k = fl[n];
        u[k] -= 0.5 * (p[nb[q + 1]] - p[nb[q]]);
        v[k] -= 0.5 * (p[nb[q + 3]] - p[nb[q + 2]]);
      }
      // перенос цвета
      const { f, c, f0, c0, dyeIn } = this;
      f0.set(f); c0.set(c);
      const s = N / M, inv = dt / s;
      for (let n = 0; n < dyeIn.length; n++) {
        const k = dyeIn[n], i = k % M, j = (k / M) | 0;
        const gx = (i + 0.5) * s - 0.5, gy = (j + 0.5) * s - 0.5;
        const xi = gx | 0, yi = gy | 0, fx = gx - xi, fy = gy - yi, b = yi * N + xi;
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        const vx = u[b] * w00 + u[b + 1] * w10 + u[b + N] * w01 + u[b + N + 1] * w11;
        const vy = v[b] * w00 + v[b + 1] * w10 + v[b + N] * w01 + v[b + N + 1] * w11;
        if (vx > -1e-4 && vx < 1e-4 && vy > -1e-4 && vy < 1e-4) continue;
        const x = clamp(i - vx * inv, 0, M - 1.001), y = clamp(j - vy * inv, 0, M - 1.001);
        const xj = x | 0, yj = y | 0, ax = x - xj, ay = y - yj, d = yj * M + xj;
        const q00 = (1 - ax) * (1 - ay), q10 = ax * (1 - ay), q01 = (1 - ax) * ay, q11 = ax * ay;
        f[k] = f0[d] * q00 + f0[d + 1] * q10 + f0[d + M] * q01 + f0[d + M + 1] * q11;
        c[k] = c0[d] * q00 + c0[d + 1] * q10 + c0[d + M] * q01 + c0[d + M + 1] * q11;
      }
      // струя
      if (m.active) {
        const gx = m.x * M - 0.5, gy = m.y * M - 0.5;
        const rf = m.rf * M, rc = m.rc * M, rk = m.rcut * M, ri = Math.ceil(rc * 2.2);
        const fr = Math.min(1, m.foamRate * dt), cr = Math.min(1, m.cremaRate * dt);
        for (let j = Math.max(0, (gy - ri) | 0); j <= Math.min(M - 1, (gy + ri) | 0); j++) {
          for (let i = Math.max(0, (gx - ri) | 0); i <= Math.min(M - 1, (gx + ri) | 0); i++) {
            const k = j * M + i, d2 = (i - gx) * (i - gx) + (j - gy) * (j - gy);
            f[k] += (1 - f[k]) * Math.min(1, fr * m.white * Math.exp(-d2 / (rf * rf)));
            f[k] -= f[k] * Math.min(1, fr * m.cutAmt * Math.exp(-d2 / (rk * rk)));
            c[k] += (m.cremaT - c[k]) * Math.min(1, cr * Math.exp(-d2 / (rc * rc)));
          }
        }
        this.fill = Math.min(1, this.fill + m.q * dt * FILL_RATE / 60);
      }
    }
  }

  /* ---------------- ЧАШКА (2D canvas) ---------------- */
  function makeNoise(n) {
    const g = 12, grid = new Float32Array((g + 1) * (g + 1));
    for (let i = 0; i < grid.length; i++) grid[i] = Math.random();
    const out = new Float32Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const x = i / n * g, y = j / n * g, xi = x | 0, yi = y | 0;
      let fx = x - xi, fy = y - yi;
      fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
      const k = yi * (g + 1) + xi;
      const a = grid[k] * (1 - fx) + grid[k + 1] * fx, b = grid[k + g + 1] * (1 - fx) + grid[k + g + 2] * fx;
      out[j * n + i] = (a * (1 - fy) + b * fy) * 0.7 + Math.random() * 0.3;
    }
    return out;
  }

  class CupRenderer {
    constructor(canvas, getFill) {
      this.cv = canvas; this.ctx = canvas.getContext('2d'); this.getFill = getFill;
    }
    layout() {
      const w = this.cv.clientWidth, h = this.cv.clientHeight;
      const size = Math.min(w, h / 1.16);
      const cx = w / 2, cy = size * 0.5 + (h - size * 1.16) / 2;
      const outer = size * 0.47;
      const liquid = outer * (0.76 + 0.1 * this.getFill()); // чашка сужается книзу
      return { w, h, cx, cy, outer, liquid, sim: liquid / RL / 2 * 1 };
    }
    toSim(px, py) {
      const L = this.layout();
      return { x: (px - L.cx) / (L.liquid / RL) / 2 + 0.5, y: (py - L.cy) / (L.liquid / RL) / 2 + 0.5 };
    }
    draw(L) {
      const ctx = this.ctx, dpr = this.cv.width / Math.max(1, this.cv.clientWidth);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, L.w, L.h);
      const { cx, cy, outer, liquid } = L;
      ctx.save();
      ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.filter = 'blur(14px)';
      ctx.beginPath(); ctx.ellipse(cx + 6, cy + 14, outer * 1.02, outer, 0, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
      const hw = outer * 0.2, hl = outer * 0.38;
      ctx.fillStyle = '#f2ece4'; ctx.strokeStyle = 'rgba(120,90,70,0.25)'; ctx.lineWidth = 1;
      roundRect(ctx, cx - hw / 2, cy + outer * 0.86, hw, hl, hw / 2); ctx.fill(); ctx.stroke();
      const g = ctx.createRadialGradient(cx - outer * 0.3, cy - outer * 0.35, outer * 0.2, cx, cy, outer);
      g.addColorStop(0, '#ffffff'); g.addColorStop(0.75, '#f3ede5'); g.addColorStop(1, '#dcd2c6');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, outer, 0, Math.PI * 2); ctx.fill();
      const wg = ctx.createRadialGradient(cx, cy, liquid * 0.98, cx, cy, outer * 0.94);
      wg.addColorStop(0, '#cfc3b5'); wg.addColorStop(1, '#f7f3ee');
      ctx.fillStyle = wg; ctx.beginPath(); ctx.arc(cx, cy, outer * 0.94, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(cx, cy, outer - 0.75, 0, Math.PI * 2); ctx.stroke();
      // подложка под жидкость (видна, пока WebGL-слой не нарисовался)
      ctx.fillStyle = '#5a2f17'; ctx.beginPath(); ctx.arc(cx, cy, liquid, 0, Math.PI * 2); ctx.fill();
    }
  }

  // отрисовка жидкости для варианта без WebGL
  class CpuLiquid {
    constructor(sim) {
      this.sim = sim;
      this.tex = document.createElement('canvas'); this.tex.width = this.tex.height = M;
      this.tctx = this.tex.getContext('2d'); this.img = this.tctx.createImageData(M, M);
      this.noise = makeNoise(M);
      this.radial = new Float32Array(M * M);
      for (let j = 0; j < M; j++) for (let i = 0; i < M; i++) this.radial[j * M + i] = Math.hypot(i + 0.5 - M / 2, j + 0.5 - M / 2) / (M * RL);
    }
    draw(ctx, L, stream, pouring, flow) {
      const { f, c } = this.sim, d = this.img.data, nz = this.noise, rad = this.radial;
      for (let k = 0, p = 0; k < M * M; k++, p += 4) {
        const n = nz[k] - 0.5, r = rad[k], cr = c[k], fv = f[k];
        const edge = smooth(0.55, 1.0, r);
        let R = 189 - 82 * cr + n * 26 * cr, G = 135 - 81 * cr + n * 18 * cr, B = 89 - 66 * cr + n * 10 * cr;
        const dk = 1 - edge * 0.3 * cr; R *= dk; G *= dk; B *= dk;
        const halo = smooth(0.04, 0.3, fv) * 0.5;
        R += (204 - R) * halo; G += (158 - G) * halo; B += (115 - B) * halo;
        const t = smooth(0.33, 0.4, fv);
        R += (252 - R) * t; G += (246 - G) * t; B += (236 - B) * t;
        d[p] = R; d[p + 1] = G; d[p + 2] = B; d[p + 3] = 255;
      }
      this.tctx.putImageData(this.img, 0, 0);
      const s = L.liquid / RL; // сторона квадрата симуляции
      ctx.save();
      ctx.beginPath(); ctx.arc(L.cx, L.cy, L.liquid, 0, Math.PI * 2); ctx.clip();
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(this.tex, L.cx - s / 2, L.cy - s / 2, s, s);
      if (stream) {
        const px = L.cx + (stream.x - 0.5) * s, py = L.cy + (stream.y - 0.5) * s;
        ctx.fillStyle = '#fffaf2'; ctx.strokeStyle = 'rgba(255,255,255,.7)'; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(px, py, pouring ? 3 + flow * 4 : 12, 0, Math.PI * 2);
        pouring ? ctx.fill() : ctx.stroke();
      }
      ctx.restore();
    }
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y); ctx.closePath();
  }

  /* ---------------- ВЕРТИКАЛЬНЫЙ ПОЛЗУНОК ---------------- */
  function makeVSlider(el, value, onInput) {
    const track = el.querySelector('.la-track'), fill = el.querySelector('.la-track-fill'), thumb = el.querySelector('.la-thumb');
    const horiz = () => track.clientWidth > track.clientHeight;
    const api = {
      value,
      set(v) {
        api.value = clamp(v, 0, 1);
        const pc = (api.value * 100) + '%';
        if (horiz()) { // на телефоне ползунки лежат горизонтально под чашкой
          fill.style.height = '100%'; fill.style.width = pc;
          thumb.style.bottom = ''; thumb.style.left = pc;
        } else {
          fill.style.width = '100%'; fill.style.height = pc;
          thumb.style.left = ''; thumb.style.bottom = pc;
        }
        track.setAttribute('aria-valuenow', Math.round(api.value * 100));
      }
    };
    const fromEvent = (e) => {
      const r = track.getBoundingClientRect();
      api.set(horiz() ? (e.clientX - r.left) / r.width : 1 - (e.clientY - r.top) / r.height);
      onInput(api.value);
    };
    track.addEventListener('pointerdown', (e) => {
      e.preventDefault(); e.stopPropagation();
      track.setPointerCapture(e.pointerId); fromEvent(e);
      const mv = (ev) => fromEvent(ev);
      const up = () => { track.removeEventListener('pointermove', mv); track.removeEventListener('pointerup', up); track.removeEventListener('pointercancel', up); };
      track.addEventListener('pointermove', mv); track.addEventListener('pointerup', up); track.addEventListener('pointercancel', up);
    });
    track.addEventListener('keydown', (e) => {
      const d = (e.key === 'ArrowUp' || e.key === 'ArrowRight') ? 0.05 : (e.key === 'ArrowDown' || e.key === 'ArrowLeft') ? -0.05 : 0;
      if (d) { e.preventDefault(); api.set(api.value + d); onInput(api.value); }
    });
    api.set(value);
    return api;
  }

  /* ---------------- ОКНО СИМУЛЯТОРА ---------------- */
  const HINTS = {
    start: '<b>1/3</b> Finger in die <b>Mitte</b> der Tasse legen und halten – die Milch fließt.',
    low: '<b>2/3</b> Jetzt <b>links-rechts</b> wackeln – gleichmäßig, mittig – und dabei langsam nach <b>unten</b> ziehen.',
    wait: '<b>2/3</b> Die Milch wartet: wackle mit dem Finger <b>links-rechts</b>!',
    lowManual: '<b>2/3</b> Von <b>oben</b> langsam nach <b>unten</b> ziehen und dabei schnell <b>hin und her</b> wackeln.',
    pull: '<b>3/3</b> Jetzt mit einem schnellen Strich nach <b>oben</b> durch die Mitte ziehen.',
    full: 'Tasse voll! Speichere dein Kunstwerk oder fang neu an.',
    done: 'Fertig! Speichere dein Kunstwerk mit <b>Foto</b> oder fang neu an.',
    demo: 'So macht es der Barista: erst hoch, dann tief wackeln, zum Schluss durchziehen.'
  };

  let ui = null;

  function buildUI() {
    const root = document.createElement('div');
    root.className = 'la-overlay';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', 'Latte Art selbst gießen');
    root.innerHTML = `
      <div class="la-top">
        <div class="la-title">Latte Art<span>Gieß dein eigenes Herz</span></div>
        <button class="la-help" type="button" aria-label="So geht's">?</button>
        <button class="la-close" type="button" aria-label="Schließen">×</button>
      </div>
      <div class="la-main">
        <div class="la-slider la-height">
          <span class="la-sl-label la-sl-hi">Hoch</span>
          <div class="la-track" role="slider" tabindex="0" aria-label="Höhe des Milchkrugs" aria-valuemin="0" aria-valuemax="100">
            <div class="la-track-fill"></div><div class="la-thumb"></div>
          </div>
          <span class="la-sl-label la-sl-lo">Tief</span>
          <button class="la-auto on" type="button" aria-pressed="true">Auto</button>
        </div>
        <div class="la-cupwrap">
          <div class="la-cupstack">
            <canvas class="la-cup"></canvas>
            <canvas class="la-liquid" aria-label="Tasse – zum Gießen gedrückt halten"></canvas>
            <svg class="la-guide" aria-hidden="true"><defs><marker id="la-arr" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="4" markerHeight="4" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#f5ebdc"/></marker></defs><circle class="la-g-dot" r="0"/><path class="la-g-path" marker-end="url(#la-arr)"/><circle class="la-g-ghost" r="0"><animateMotion dur="2.6s" repeatCount="indefinite" path="M0 0" calcMode="linear"/></circle></svg>
            <div class="la-intro" hidden>
              <svg class="la-intro-svg" aria-hidden="true"><path class="la-i-trail"/><circle class="la-i-finger" r="0"/></svg>
              <div class="la-intro-card">
                <p class="la-intro-step"></p>
                <button type="button" class="la-intro-go">Verstanden – los!</button>
              </div>
            </div>
          </div>
        </div>
        <div class="la-slider la-flow">
          <span class="la-sl-label">Fluss</span>
          <div class="la-track" role="slider" tabindex="0" aria-label="Milchfluss" aria-valuemin="0" aria-valuemax="100">
            <div class="la-track-fill"></div><div class="la-thumb"></div>
          </div>
          <span class="la-sl-label la-flow-val">60%</span>
        </div>
      </div>
      <div class="la-fill"><button class="la-auto la-assist on" type="button" aria-pressed="true" title="Der Krug wackelt automatisch">Wackel-Hilfe</button><div class="la-fillbar"><i></i></div><span class="la-fill-txt">Tasse 30 %</span></div>
      <p class="la-hint"></p>
      <div class="la-actions">
        <button type="button" data-act="reset"><svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 1 0 2.4-5.7M4 4v4h4"/></svg>Neu</button>
        <button type="button" data-act="demo" class="la-primary"><svg viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg>Vorführen</button>
        <button type="button" data-act="photo"><svg viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>Foto</button>
      </div>`;
    document.body.appendChild(root);

    const cupCanvas = root.querySelector('.la-cup');
    const liqCanvas = root.querySelector('.la-liquid');
    let sim, cpuLiquid = null;
    try { sim = new GpuSim(liqCanvas); }
    catch (err) {
      sim = new CpuSim();
      cpuLiquid = new CpuLiquid(sim);
      liqCanvas.style.opacity = '0';
    }
    const rend = new CupRenderer(cupCanvas, () => sim.fill);
    const state = {
      root, sim, rend, cpuLiquid, cupCanvas, liqCanvas, gpu: !cpuLiquid,
      pouring: false, pt: null, lastPt: null, vel: { x: 0, y: 0 },
      flow: 0.6, height: 1, auto: true, assist: true, wig: 0, simPt: null,
      demo: null, running: false, last: 0, hintKey: ''
    };

    state.heightSl = makeVSlider(root.querySelector('.la-height'), 1, (v) => { state.height = v; setAuto(false); });
    state.flowSl = makeVSlider(root.querySelector('.la-flow'), 0.6, (v) => { state.flow = Math.max(0.15, v); updateFlowLabel(); });
    const autoBtn = root.querySelector('.la-auto');
    function setAuto(on) { state.auto = on; autoBtn.classList.toggle('on', on); autoBtn.setAttribute('aria-pressed', on); }
    state.setAuto = setAuto;
    autoBtn.addEventListener('click', () => setAuto(!state.auto));
    const assistBtn = root.querySelector('.la-assist');
    assistBtn.addEventListener('click', () => {
      state.assist = !state.assist; state.hintKey = '';
      assistBtn.classList.toggle('on', state.assist); assistBtn.setAttribute('aria-pressed', state.assist);
    });
    function updateFlowLabel() { root.querySelector('.la-flow-val').textContent = Math.round(state.flow * 100) + '%'; }
    state.updateFlowLabel = updateFlowLabel;

    // --- ввод на чашке (верхний слой — WebGL-канвас) ---
    const ptFromEvent = (e) => {
      const r = liqCanvas.getBoundingClientRect();
      const off = e.pointerType === 'touch' ? 34 : 0; // струя чуть выше пальца, чтобы её было видно
      return rend.toSim(e.clientX - r.left, e.clientY - r.top - off);
    };
    liqCanvas.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      stopDemo();
      liqCanvas.setPointerCapture(e.pointerId);
      state.pouring = true; state.pt = ptFromEvent(e); state.lastPt = { ...state.pt };
    });
    liqCanvas.addEventListener('pointermove', (e) => {
      if (!state.pouring && e.pointerType !== 'mouse') return;
      if (state.demo) return;
      state.pt = ptFromEvent(e);
    });
    const end = (e) => { if (state.demo) return; state.pouring = false; if (e.pointerType !== 'mouse') state.pt = null; }; // палец убрали — кольцо-прицел не оставляем
    liqCanvas.addEventListener('pointerup', end);
    liqCanvas.addEventListener('pointercancel', end);
    liqCanvas.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && !state.pouring) state.pt = null; });

    root.querySelector('.la-close').addEventListener('click', close);
    root.querySelector('.la-help').addEventListener('click', () => { stopDemo(); showIntro(); });
    root.querySelector('.la-intro-go').addEventListener('click', hideIntro);
    root.querySelector('[data-act="reset"]').addEventListener('click', () => { stopDemo(); reset(); });
    root.querySelector('[data-act="demo"]').addEventListener('click', () => { reset(); startDemo(); });
    root.querySelector('[data-act="photo"]').addEventListener('click', savePhoto);
    root.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    ['touchstart', 'touchmove', 'wheel', 'mousedown'].forEach((t) => root.addEventListener(t, (e) => e.stopPropagation(), { passive: true }));

    new ResizeObserver(resizeCanvas).observe(root.querySelector('.la-cupwrap'));

    ui = state;
    return state;
  }

  function resizeCanvas() {
    if (!ui) return;
    ui.heightSl.set(ui.heightSl.value); ui.flowSl.set(ui.flowSl.value);
    ui.hintKey = ''; ui.guideKey = ''; // стрелку-подсказку перерисовать под новый размер
    const wrap = ui.root.querySelector('.la-cupwrap');
    const w = wrap.clientWidth, h = wrap.clientHeight;
    const size = Math.max(120, Math.min(w, h / 1.16, 520));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    for (const cv of [ui.cupCanvas, ui.liqCanvas]) {
      cv.style.width = size + 'px';
      cv.style.height = size * 1.16 + 'px';
      cv.width = Math.round(size * dpr);
      cv.height = Math.round(size * 1.16 * dpr);
    }
  }

  function reset() {
    ui.sim.reset(); ui.pulled = false;
    ui.hc = 0; ui.tc = ui.clock || 0; ui.side = 0; ui.xc = null; ui.helpY = null; ui.helpX = null; ui.pullOff = null; ui.wigAct = 0; ui.fxc = null;
    if (ui.auto) { ui.height = 1; ui.heightSl.set(1); }
  }

  /* --- демонстрация: классическая розетта --- */
  function startDemo() {
    ui.demo = { t: 0 };
    ui.flow = 0.7; ui.flowSl.set(0.7); ui.updateFlowLabel();
    ui.setAuto(true);
  }
  function stopDemo() {
    if (ui && ui.demo) {
      ui.demo = null; ui.pouring = false; ui.setAuto(true);
      ui.flow = Math.max(0.15, ui.flowSl.value); // демо могло сбавить поток на протяжке
    }
  }
  // Демо ведёт «палец» так же, как подсказки просят человека, — остальное делают Auto и Wackel-Hilfe
  function demoStep(k) {
    const d = ui.demo, f = ui.sim.fill;
    d.t += k / 60;
    ui.pouring = true;
    if (f < LOW_AT) ui.pt = { x: 0.5, y: 0.46 };                                  // 1) в центр, высоко
    else if (f < PULL_AT) {                                                       // 2) влево-вправо и вниз
      if (d.low == null) d.low = d.t;
      const p = (f - LOW_AT) / (PULL_AT - LOW_AT);
      ui.pt = { x: 0.5 + Math.sin((d.t - d.low) * Math.PI * 2 * T.wigHz) * 0.08, y: 0.37 + 0.4 * p };
    }
    else {                                                                        // 3) протяжка вверх
      if (d.pull == null) d.pull = d.t;
      const y = 0.78 - (d.t - d.pull) * 1.3;
      if (y < 0.24) { ui.pouring = false; ui.pt = null; ui.demo = null; ui.pulled = true; }
      else ui.pt = { x: 0.5, y };
    }
  }

  function tick(now) {
    if (!ui || !ui.running) return;
    const dt = Math.min(0.1, (now - ui.last) / 1000 || 0.016);
    ui.last = now;
    const k = clamp(dt * 60, 0.5, 2.5); // шаг физики в «кадрах по 1/60 с»

    step(k);
    render();
    updateStatus();
    requestAnimationFrame(tick);
  }

  // Фазы розетты по наполнению чашки (для авто-режима, подсказок и стрелок)
  // короткая низкая фаза (~3 с), как у бариста: дольше — пена упирается в стенку и листики сливаются
  let LOW_AT = 0.62, PULL_AT = 0.86;
  function step(k) {
    const f = ui.sim.fill;
    if (ui.demo) demoStep(k);
    const help = ui.assist || !!ui.demo;
    if (ui.auto) { // автоматическая высота: сначала высоко, после половины — низко, в конце — приподнять для протяжки
      const target = f < LOW_AT ? 1 : f >= PULL_AT ? 0.55 : 0.08;
      ui.height += (target - ui.height) * Math.min(1, 0.12 * k);
      ui.heightSl.set(ui.height);
    }
    // Качание пальцем: оцениваем, качает ли человек влево-вправо, и с каким размахом
    const fp = ui.pt;
    if (fp) {
      if (ui.fxc == null) { ui.fxc = fp.x; ui.famp = 0; }
      ui.fxc += (fp.x - ui.fxc) * Math.min(1, 0.06 * k);
      const off = fp.x - ui.fxc;
      ui.famp += (Math.abs(off) - ui.famp) * Math.min(1, 0.08 * k);
      if (Math.abs(off) > 0.012 && Math.sign(off) !== ui.fside) { ui.fside = Math.sign(off); ui.fcross = ui.clock || 0; }
      ui.foff = off;
    } else { ui.fxc = null; ui.fside = 0; ui.foff = 0; }
    const wiggling = !!fp && ui.famp > 0.01 && (ui.clock || 0) - (ui.fcross || -9) < 0.45;
    ui.wigAct = clamp((ui.wigAct || 0) + (wiggling ? 0.12 : -0.08) * k, 0, 1);
    ui.wiggling = wiggling;

    // Wackel-Hilfe лишь сглаживает дрожание пальца и плавно ведёт питчер вниз.
    // Центровку, размах, частоту качания и росчерк человек делает сам — как в жизни:
    // криво, мелко, медленно или без отхода назад — и ёлочка не получится.
    let pt = ui.pt;
    const lowPhase = f >= LOW_AT && f < PULL_AT;
    if (pt && help && f >= LOW_AT) {
      let x, y = pt.y;
      if (lowPhase) {
        const tx = pt.x;
        x = ui.helpX == null ? tx : ui.helpX + (tx - ui.helpX) * Math.min(1, 0.6 * k);
        ui.helpX = x;
        const prev = ui.helpY == null ? clamp(y, 0.3, 0.8) : ui.helpY;
        y = prev + clamp(clamp(y, 0.3, 0.8) - prev, -0.006 * k, 0.006 * k); // палец ведёт вниз, без рывков
        ui.helpY = y; ui.pullOff = null;
      } else {
        x = pt.x;
        if (ui.helpY != null) { // протяжка начинается оттуда, где стоит питчер, а не где палец
          if (ui.pullOff == null) ui.pullOff = y;              // где палец начал росчерк
          y = ui.helpY + (y - ui.pullOff) * 1.3;               // росчерк должен быть настоящим, лишь чуть усилен
        }
      }
      pt = { x, y };
    } else if (f < LOW_AT || !help) { ui.helpY = null; ui.helpX = null; ui.pullOff = null; }
    else if (!ui.pouring) ui.pullOff = null; // палец подняли — новый росчерк снова от питчера
    // с помощью молоко в низкой фазе льётся, только пока человек качает пальцем
    const gate = !(help && lowPhase) || ui.wigAct > 0.3;
    ui.waiting = help && lowPhase && ui.pouring && !gate;
    ui.simPt = pt;
    // на протяжке в авто-режиме струя тоньше
    const flow = (ui.auto && f >= PULL_AT) ? Math.min(ui.flow, 0.35) : ui.flow;
    if (pt && ui.lastPt) { // скорость питчера (доля чашки за кадр), сглаженная
      ui.vel.x = ui.vel.x * 0.6 + (pt.x - ui.lastPt.x) / k * 0.4;
      ui.vel.y = ui.vel.y * 0.6 + (pt.y - ui.lastPt.y) / k * 0.4;
    }
    ui.lastPt = pt ? { ...pt } : null;
    if (f >= PULL_AT && ui.pouring && ui.vel.y < -0.008) ui.pulled = true; // протяжка сделана
    const sp = Math.hypot(ui.vel.x, ui.vel.y);
    ui.env = Math.max(sp, (ui.env || 0) * Math.pow(0.97, k));
    // счётчик полувзмахов: +1 каждый раз, когда питчер пересекает середину своего качания
    ui.clock = (ui.clock || 0) + k / 60;
    if (pt) {
      if (ui.xc == null) ui.xc = pt.x;
      ui.xc += (pt.x - ui.xc) * Math.min(1, 0.04 * k);
      const off = pt.x - ui.xc;
      if (Math.abs(off) > 0.025 && Math.sign(off) !== ui.side) {
        if (ui.side) { ui.hc++; ui.hp = clamp(ui.clock - ui.tc, 0.05, 1); }
        ui.side = Math.sign(off); ui.tc = ui.clock;
      }
    }
    const h = (ui.hc || 0) + Math.min(0.95, (ui.clock - (ui.tc || 0)) / (ui.hp || 0.12));
    ui.hLast = h;
    const inside = pt && Math.hypot(pt.x - 0.5, pt.y - 0.5) < RL - 0.01;
    ui.sim.step({
      pouring: ui.pouring && inside && gate,
      x: pt ? pt.x : 0.5, y: pt ? pt.y : 0.5,
      vx: ui.vel.x, vy: ui.vel.y, env: ui.env, flow, height: ui.height, h
    }, k);
  }

  function render() {
    const L = ui.rend.layout();
    const pouring = ui.pouring && ui.sim.fill < 1 && !ui.waiting; // ждём качания — струи нет
    ui.rend.draw(L);
    const pt = ui.simPt || ui.pt;
    if (ui.gpu) ui.sim.render(L, pt, pouring, ui.flow);
    else ui.cpuLiquid.draw(ui.rend.ctx, L, pt, pouring, ui.flow);
  }

  function updateStatus() {
    const f = ui.sim.fill;
    ui.root.querySelector('.la-fillbar i').style.width = (f * 100) + '%';
    ui.root.querySelector('.la-fill-txt').textContent = f >= 1 ? 'Tasse voll' : 'Tasse ' + Math.round(f * 100) + ' %';
    let key = 'start';
    if (ui.demo) key = 'demo';
    else if (f >= 1) key = 'full';
    else if (ui.pulled && !ui.pouring) key = 'done';
    else if (f >= PULL_AT) key = 'pull';
    else if (f >= LOW_AT) key = ui.waiting ? 'wait' : ui.assist ? 'low' : 'lowManual';
    if (key !== ui.hintKey) {
      ui.hintKey = key; ui.root.querySelector('.la-hint').innerHTML = HINTS[key];
      ui.root.querySelector('.la-hint').classList.toggle('warn', key === 'wait');
      const gk = key === 'wait' ? 'low' : key;
      if (gk !== ui.guideKey) { ui.guideKey = gk; drawGuide(gk); }
    }
    ui.root.querySelector('.la-guide').classList.toggle('dim', ui.pouring);
  }

  /* --- вступление: «призрачный палец» показывает движение ёлочки --- */
  const INTRO = [ // [до секунды, подпись]
    [1.9, '<b>1</b> Finger in die <b>Mitte</b> legen und halten'],
    [5.3, '<b>2</b> <b>Links-rechts</b> wackeln und langsam nach <b>unten</b>'],
    [7.4, '<b>3</b> Schnell nach <b>oben</b> durchziehen']
  ];
  function introPos(t) { // положение пальца (доли чашки) и «прижат» ли он
    if (t < 1.6) return { x: 0.5, y: 0.46, down: true };
    if (t < 1.9) { const p = (t - 1.6) / 0.3; return { x: 0.5, y: 0.46 - 0.09 * p, down: true }; }
    if (t < 5.1) { const p = (t - 1.9) / 3.2; return { x: 0.5 + Math.sin((t - 1.9) * Math.PI * 2 * 2.5) * 0.1 * (1 - 0.35 * p), y: 0.37 + 0.4 * p, down: true }; }
    if (t < 5.6) return { x: 0.5, y: 0.78, down: false };
    if (t < 6.3) { const p = (t - 5.6) / 0.7; return { x: 0.5, y: 0.78 - 0.5 * p * (2 - p), down: true }; }
    return { x: 0.5, y: 0.28, down: false };
  }
  function showIntro() {
    const el = ui.root.querySelector('.la-intro');
    el.hidden = false; ui.intro = { t0: performance.now(), trail: [], step: -1 };
    requestAnimationFrame(introFrame);
  }
  function hideIntro() {
    ui.root.querySelector('.la-intro').hidden = true; ui.intro = null;
    try { localStorage.setItem('la-intro-seen', '1'); } catch (e) {}
  }
  function introFrame(now) {
    if (!ui || !ui.intro || !ui.running) return;
    const I = ui.intro, t = ((now - I.t0) / 1000) % 7.6;
    const svg = ui.root.querySelector('.la-intro-svg');
    const L = ui.rend.layout(), u = L.liquid / RL;
    svg.setAttribute('viewBox', `0 0 ${L.w} ${L.h}`);
    const P = introPos(t), X = L.cx + (P.x - 0.5) * u * 2, Y = L.cy + (P.y - 0.5) * u * 2;
    const step = INTRO.findIndex((s) => t < s[0]);
    if (step !== I.step) { I.step = step; I.trail = []; ui.root.querySelector('.la-intro-step').innerHTML = INTRO[Math.max(0, step)][1]; }
    if (P.down) I.trail.push(X.toFixed(1) + ' ' + Y.toFixed(1));
    svg.querySelector('.la-i-trail').setAttribute('d', I.trail.length ? 'M' + I.trail.join(' L') : '');
    const fg = svg.querySelector('.la-i-finger');
    fg.setAttribute('cx', X.toFixed(1)); fg.setAttribute('cy', Y.toFixed(1));
    fg.setAttribute('r', (u * (P.down ? 0.06 : 0.045)).toFixed(1));
    fg.classList.toggle('up', !P.down);
    requestAnimationFrame(introFrame);
  }

  // Стрелка-подсказка поверх чашки: куда вести палец на текущем шаге
  function drawGuide(key) {
    const svg = ui.root.querySelector('.la-guide');
    const L = ui.rend.layout(), u = L.liquid / RL;        // доля симуляции → css px
    const X = (x) => (L.cx + (x - 0.5) * u * 2).toFixed(1), Y = (y) => (L.cy + (y - 0.5) * u * 2 - 0).toFixed(1);
    svg.setAttribute('viewBox', `0 0 ${L.w} ${L.h}`);
    const dot = svg.querySelector('.la-g-dot'), path = svg.querySelector('.la-g-path');
    let d = '', dotR = 0, dx = 0.5, dy = 0.46;
    if (key === 'start') dotR = u * 0.07;
    else if (key === 'low' || key === 'lowManual' || key === 'wait') {
      dx = 0.5; dy = 0.37; dotR = u * 0.045;
      d = `M${X(0.5)} ${Y(0.37)}`; // ёлочкой: влево-вправо и вниз
      for (let i = 1; i <= 8; i++) d += ` L${X(0.5 + (i % 2 ? 0.09 : -0.09) * (1 - i / 16))} ${Y(0.37 + i * 0.05)}`;
    } else if (key === 'pull') { dx = 0.5; dy = 0.8; dotR = u * 0.045; d = `M${X(0.5)} ${Y(0.78)} L${X(0.5)} ${Y(0.27)}`; }
    dot.setAttribute('cx', X(dx)); dot.setAttribute('cy', Y(dy)); dot.setAttribute('r', dotR.toFixed(1));
    path.setAttribute('d', d);
    // «призрачный палец» бежит по стрелке и показывает движение
    const ghost = svg.querySelector('.la-g-ghost'), mo = ghost.querySelector('animateMotion');
    ghost.setAttribute('r', d ? (u * 0.035).toFixed(1) : 0);
    if (d) { mo.setAttribute('path', d); mo.setAttribute('dur', key === 'pull' ? '1.2s' : '2.6s'); try { mo.beginElement(); } catch (e) {} }
    svg.classList.toggle('hide', !dotR);
  }

  /* --- фото на память --- */
  function savePhoto() {
    const pt = ui.pt, spt = ui.simPt; ui.pt = null; ui.simPt = null;
    render(); // кадр без курсора; WebGL-канвас читаем сразу, в том же такте
    ui.pt = pt; ui.simPt = spt;
    const W = 1080, H = 1350, cv = ui.cupCanvas;
    const out = document.createElement('canvas'); out.width = W; out.height = H;
    const c = out.getContext('2d');
    const bg = c.createRadialGradient(W / 2, H * 0.45, 50, W / 2, H * 0.45, H * 0.8);
    bg.addColorStop(0, '#4a3324'); bg.addColorStop(1, '#22160f');
    c.fillStyle = bg; c.fillRect(0, 0, W, H);
    const s = W * 0.82 / cv.width, dx = (W - cv.width * s) / 2, dy = H * 0.08;
    c.drawImage(cv, dx, dy, cv.width * s, cv.height * s);
    if (ui.gpu) c.drawImage(ui.liqCanvas, dx, dy, cv.width * s, cv.height * s);
    c.fillStyle = '#f5ebdc'; c.textAlign = 'center';
    c.font = '700 84px Caveat, cursive'; c.fillText('Meine Latte Art', W / 2, H - 150);
    c.font = '500 40px Caveat, cursive'; c.fillStyle = '#d9b48a';
    c.fillText('Mamas Süßigkeiten · Leipzig', W / 2, H - 90);
    out.toBlob(async (blob) => {
      if (!blob) return;
      const file = new File([blob], 'latte-art.png', { type: 'image/png' });
      try {
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: 'Meine Latte Art' });
          return;
        }
      } catch (e) { if (e && e.name === 'AbortError') return; }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = 'latte-art.png';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    }, 'image/png');
  }

  /* --- открыть / закрыть --- */
  let lastFocus = null;
  function open(origin) {
    if (!ui) buildUI();
    if (ui.running) return;
    lastFocus = document.activeElement;
    const x = origin ? origin.x : window.innerWidth / 2, y = origin ? origin.y : window.innerHeight / 2;
    ui.root.style.setProperty('--ox', x + 'px');
    ui.root.style.setProperty('--oy', y + 'px');
    ui.root.classList.add('open');
    document.documentElement.classList.add('la-lock');
    resizeCanvas();
    reset(); ui.hintKey = ''; ui.guideKey = '';
    ui.running = true; ui.last = performance.now();
    requestAnimationFrame(tick);
    let seen = false; try { seen = localStorage.getItem('la-intro-seen') === '1'; } catch (e) {}
    if (!seen && !location.hash.includes('nointro')) showIntro();
    setTimeout(() => ui.root.querySelector('.la-close').focus({ preventScroll: true }), 50);
  }
  function close() {
    if (!ui) return;
    stopDemo();
    ui.running = false; ui.pouring = false; ui.pt = null;
    ui.root.classList.remove('open');
    document.documentElement.classList.remove('la-lock');
    if (lastFocus && lastFocus.focus) lastFocus.focus({ preventScroll: true });
  }

  /* =====================================================================
     ВХОД №1 — питчер рядом с чашкой на экране «Кофе»
     ===================================================================== */
  const FRAME_W = 720, FRAME_H = 1280;
  const PITCHER_ANCHOR = { x: 520, y: 1000 };  // точка на кадре (подставка справа от чашки)
  const CUP_CENTER = { x: 288, y: 790 };        // центр чашки на кадре
  const SHOW_FROM_FRAME = 105;                  // кофе уже в чашке

  let pitcher = null, pitcherVisible = false, holdUntil = 0, holdUsed = false;

  function buildPitcher() {
    const wrap = document.createElement('div');
    wrap.className = 'la-pitcher';
    wrap.innerHTML = `
      <button type="button" class="la-pitcher-btn" aria-label="Latte Art selbst gießen">
        <span class="la-pitcher-ring"></span>
        <svg class="la-pitcher-svg" viewBox="0 0 80 96" aria-hidden="true">
          <defs>
            <linearGradient id="laSteel" x1="0" x2="1">
              <stop offset="0" stop-color="#8d939a"/><stop offset=".28" stop-color="#eef1f4"/>
              <stop offset=".55" stop-color="#b9bfc6"/><stop offset=".85" stop-color="#f6f7f9"/><stop offset="1" stop-color="#9aa0a7"/>
            </linearGradient>
          </defs>
          <ellipse cx="38" cy="90" rx="25" ry="4" fill="rgba(0,0,0,.25)"/>
          <path d="M60 36 q16 2 15 20 q-1 16 -13 18" fill="none" stroke="#3f4246" stroke-width="7" stroke-linecap="round"/>
          <path d="M14 26 L4 14 L30 20 L58 18 Q60 18 60 22 L64 82 Q64 90 56 90 L22 90 Q14 90 14 82 Z" fill="url(#laSteel)" stroke="#4e545b" stroke-width="2"/>
          <path d="M4 14 L30 20 L58 18" fill="none" stroke="#fdfdfd" stroke-width="1.4"/>
          <path d="M16 46 Q38 50 62 46" fill="none" stroke="rgba(120,125,130,.35)" stroke-width="1"/>
        </svg>
        <span class="la-pitcher-tag">Latte Art</span>
      </button>`;
    document.getElementById('stage').appendChild(wrap);
    wrap.querySelector('button').addEventListener('click', (e) => {
      e.stopPropagation();
      const cup = framePointToScreen(CUP_CENTER);
      wrap.classList.add('pour');
      setTimeout(() => { open(cup); wrap.classList.remove('pour'); }, 380);
    });
    ['touchstart', 'mousedown'].forEach((t) => wrap.addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
    return wrap;
  }

  // где на экране оказывается точка кадра (кадр вписан «cover», как в drawSection)
  function framePointToScreen(pt) {
    const cv = document.getElementById('canvasCoffee');
    if (!cv) return null;
    const r = cv.getBoundingClientRect();
    if (!r.width) return null;
    const ir = FRAME_W / FRAME_H, cr = r.width / r.height;
    let dw, dh, dx, dy;
    if (ir > cr) { dh = r.height; dw = dh * ir; dx = (r.width - dw) / 2; dy = 0; }
    else { dw = r.width; dh = dw / ir; dx = 0; dy = (r.height - dh) / 2; }
    return { x: r.left + dx + pt.x / FRAME_W * dw, y: r.top + dy + pt.y / FRAME_H * dh, scale: dw / FRAME_W };
  }

  function positionPitcher() {
    const p = framePointToScreen(PITCHER_ANCHOR);
    if (!p || !pitcher) return;
    pitcher.style.left = p.x + 'px';
    pitcher.style.top = p.y + 'px';
    pitcher.style.setProperty('--s', clamp(p.scale / 0.634, 1, 1.5).toFixed(3));
  }

  function anyPanelOpen() {
    return ['coffeeBottomSheet', 'discoverCard', 'legalCard', 'menuNav'].some((id) => {
      const el = document.getElementById(id);
      return el && (el.classList.contains('active') || el.classList.contains('open'));
    });
  }

  /* Вызывается из цикла рендера сайта на каждом кадре */
  function onFrame(section, frameIdx, transitioning) {
    if (!pitcher) pitcher = buildPitcher();
    const show = section === 0 && frameIdx >= SHOW_FROM_FRAME && !transitioning && !(ui && ui.running);
    if (show !== pitcherVisible) {
      pitcherVisible = show;
      if (show) positionPitcher();
      pitcher.classList.toggle('show', show);
    }
    pitcher.classList.toggle('dimmed', anyPanelOpen());
  }

  /* Первый раз, когда чашка налита до конца, придерживаем экран «Кофе» ~1,6 c,
     чтобы питчер успели заметить; дальше сайт листается как раньше. */
  function holdCoffee() {
    const now = performance.now();
    if (!holdUsed) {
      holdUsed = true; holdUntil = now + 1600;
      if (pitcher) { pitcher.classList.remove('hello'); void pitcher.offsetWidth; pitcher.classList.add('hello'); }
    }
    return now < holdUntil;
  }

  window.addEventListener('resize', () => { if (pitcherVisible) positionPitcher(); });

  /* =====================================================================
     ВХОД №2 — пункты меню (бургер, шапка, Kaffeekarte): класс .nav-open-latte
     ===================================================================== */
  document.addEventListener('click', (e) => {
    const a = e.target.closest('.nav-open-latte');
    if (!a) return;
    e.preventDefault();
    const sheet = document.getElementById('coffeeBottomSheet');
    const sheetClose = document.getElementById('closeBottomSheet');
    if (sheet && sheet.classList.contains('active') && sheetClose) sheetClose.click();
    const r = a.getBoundingClientRect();
    setTimeout(() => open({ x: r.left + r.width / 2, y: r.top + r.height / 2 }), 120);
  });

  // ссылка вида mamassus.de/#latte-art сразу открывает симулятор
  if (location.hash === '#latte-art') window.addEventListener('load', () => setTimeout(() => open(), 600));

  window.LatteArt = { open, close, onFrame, holdCoffee, _ui: () => ui, _T: T, _step: (k) => step(k), _render: () => render(), _phase: (a, b) => { LOW_AT = a; PULL_AT = b; } };
})();
