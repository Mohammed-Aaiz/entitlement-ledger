import { memo, useEffect, useRef, useState } from 'react';

const MAX_LINES = 24;
const MAX_CLICKS = 3;
const FRAME_INTERVAL = 1000 / 12;
const MAX_WIDTH = 720;
const MAX_HEIGHT = 450;
const MOTION_QUERY = '(min-width: 768px) and (prefers-reduced-motion: no-preference)';
const WAVES = ['top', 'middle', 'bottom'] as const;
const SHAPES = [
  { x: 10, y: 0.5, rotation: -0.4, offset: 1, step: 0.2, light: 0.2, flip: 1, depth: 1, drift: 0.6 },
  { x: 5, y: 0, rotation: 0.2, offset: 2, step: 0.15, light: 1, flip: 0, depth: 0, drift: 1 },
  { x: 2, y: -0.7, rotation: -1, offset: 1.5, step: 0.2, light: 0.32, flip: 0, depth: 0.6, drift: 1.4 },
] as const;

type Wave = typeof WAVES[number];
type WavePosition = { x?: number; y?: number; rotate?: number };

interface FloatingLinesProps {
  linesGradient: readonly string[];
  enabledWaves: readonly Wave[];
  lineCount: number | readonly number[];
  lineDistance: number | readonly number[];
  topWavePosition?: WavePosition;
  middleWavePosition?: WavePosition;
  bottomWavePosition?: WavePosition;
  bendStrength: number;
  interactive?: boolean;
  clickSwirl?: boolean;
  lineStyle: 'solid' | 'dashed' | 'dotted';
  lineWidth: number;
  glow: number;
  brightness: number;
  animationSpeed: number;
  amplitude: number;
  depthOfField: number;
  edgeFade: number;
  bendRadius: number;
  mouseDamping?: number;
  parallax?: boolean;
  parallaxStrength: number;
  intro?: boolean;
  lightMode?: boolean;
}

const vertexShader = `#version 300 es
void main() {
  vec2 position = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(position * 2.0 - 1.0, 0.0, 1.0);
}
`;

const fragmentShader = `#version 300 es
precision highp float;
precision highp int;
uniform vec2 uResolution;
uniform float uRatio;
uniform vec4 uWave[3];
uniform vec4 uShape[3];
uniform vec4 uParallax[3];
uniform int uCount[3];
uniform vec4 uLine[${MAX_LINES * 3}];
uniform vec3 uLineColor[${MAX_LINES * 3}];
uniform vec2 uMouseWarp[3];
uniform float uHaloReach;
uniform float uWidth;
uniform float uGlow;
uniform float uBrightness;
uniform float uFocus;
uniform float uEdgeFade;
uniform float uInfluence;
uniform float uBendRadius;
uniform float uBendStrength;
uniform vec4 uClicks[${MAX_CLICKS}];
uniform float uLight;
uniform float uOpacity;
uniform float uStyle;
uniform float uSpacing;
out vec4 outColor;

vec3 toSrgb(vec3 color) {
  return pow(max(color, 0.0), vec3(1.0 / 2.2));
}

vec2 warp(vec2 point, float rotation, float flip) {
  float angle = rotation * log(length(point) + 1.0);
  vec2 rotated = point * mat2(cos(angle), sin(angle), -sin(angle), cos(angle));
  if (flip > 0.5) rotated.x = -rotated.x;
  return rotated;
}

void main() {
  vec2 screen = (2.0 * gl_FragCoord.xy - uResolution) / uResolution.y;
  screen.y = -screen.y;
  for (int k = 0; k < ${MAX_CLICKS}; k++) {
    vec4 click = uClicks[k];
    if (click.w == 0.0) continue;
    float age = click.z;
    float turn = 1.9 * smoothstep(0.0, 0.23, age) * exp(-max(age - 0.23, 0.0) * 1.1) * click.w;
    float spread = 0.3 * (1.0 + age * 0.55);
    vec2 offset = screen - click.xy;
    float angle = turn * exp(-dot(offset, offset) / (spread * spread));
    screen = click.xy + mat2(cos(angle), sin(angle), -sin(angle), cos(angle)) * offset;
  }

  vec3 light = vec3(0.0);
  vec3 bloom = vec3(0.0);
  vec3 inkColor = vec3(0.0);
  float inkAlpha = 0.0;
  float aa = max(0.75 * uRatio, 0.7);
  float invSigma = 1.0 / max(uBendRadius * uBendRadius, 1e-4);
  float tight = 1.0 / (2.6 * uRatio);
  float wide = 1.0 / (11.0 * uRatio);
  for (int w = 0; w < 3; w++) {
    int count = uCount[w];
    if (count <= 0) continue;
    vec4 wave = uWave[w];
    vec4 shape = uShape[w];
    vec2 r = warp(screen + uParallax[w].xy, wave.z, shape.w);
    vec2 rm = uMouseWarp[w];
    float blur = uFocus * uParallax[w].z;
    float width = uWidth * (1.0 + blur * 2.5);
    float soft = aa * (1.0 + blur * 7.0);
    float energy = (uWidth + aa) / (width + soft) * shape.z;
    float cut = uHaloReach + width * 2.0 + soft;
    float sx = sin(r.x);
    float cx = cos(r.x);
    float along = r.x - rm.x;
    float pull = uInfluence * exp(-along * along * invSigma);
    float level = r.y + wave.y;
    int first = w * ${MAX_LINES};
    for (int i = 0; i < ${MAX_LINES}; i++) {
      if (i >= count) break;
      vec4 line = uLine[first + i];
      float y = (sx * line.x + cx * line.y) * line.z;
      float near = 0.0;
      if (pull > 0.002) {
        float across = y - wave.y - rm.y;
        near = exp(-across * across * invSigma) * pull;
        float push = uBendStrength * near;
        y += across * (uBendStrength < 0.0 ? min(-push, 2.5) : -min(push, 0.9));
      }
      float slope = (cx * line.x - sx * line.y) * line.z;
      float pixelStep = (2.0 / uResolution.y) * length(vec2(1.0, slope));
      float d = abs(level - y) / pixelStep;
      if (d >= cut) continue;
      float gap = d;
      float size = width;
      if (uStyle > 0.5) {
        float period = uSpacing / (uResolution.y * 0.5);
        float cell = (fract((r.x + line.w) / period + float(i) * 0.37) - 0.5) * uSpacing;
        float span = uStyle > 1.5 ? max(uSpacing * 0.32 - width, 0.0) : 0.0;
        gap = length(vec2(max(abs(cell) - span, 0.0), d));
        size = uStyle > 1.5 ? width : width * 1.6;
      }
      float core = 1.0 - smoothstep(size - soft, size + soft, gap);
      float fall = 1.0 - d / cut;
      float halo = (exp(-gap * tight) * 0.3 + exp(-d * wide) * 0.02 * fall * fall) * uGlow;
      vec3 color = uLineColor[first + i];
      float lift = 1.0 + near * 0.8;
      light += color * core * energy * lift;
      bloom += color * halo * shape.z * lift;
      if (uLight > 0.5) {
        float alpha = clamp((core * energy * 1.15 + halo * shape.z * 0.12) * lift, 0.0, 1.0);
        float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
        vec3 ink = color * min(1.0, 0.16 / max(luma, 0.001));
        inkColor = ink * alpha + inkColor * (1.0 - alpha);
        inkAlpha = alpha + inkAlpha * (1.0 - alpha);
      }
    }
  }

  float edge = 1.0;
  if (uEdgeFade > 0.0) {
    float x = gl_FragCoord.x / uResolution.x;
    float fade = uEdgeFade * 0.45;
    edge = smoothstep(0.0, fade, x) * smoothstep(0.0, fade, 1.0 - x);
  }
  if (uLight > 0.5) {
    float alpha = inkAlpha * edge * uOpacity;
    outColor = vec4(toSrgb(inkColor / max(inkAlpha, 1e-4)) * alpha, alpha);
  } else {
    vec3 capped = 0.28 * (1.0 - exp(-bloom / 0.28));
    vec3 glow = toSrgb(1.0 - exp(-(light + capped) * uBrightness * 1.2)) * edge * uOpacity;
    outColor = vec4(glow, max(glow.r, max(glow.g, glow.b)));
  }
}
`;

type Uniform = WebGLUniformLocation | null;

function linkProgram(gl: WebGL2RenderingContext) {
  const vertex = gl.createShader(gl.VERTEX_SHADER);
  const fragment = gl.createShader(gl.FRAGMENT_SHADER);
  const program = gl.createProgram();
  if (vertex && fragment && program) {
    gl.shaderSource(vertex, vertexShader);
    gl.shaderSource(fragment, fragmentShader);
    gl.compileShader(vertex);
    gl.compileShader(fragment);
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
  }
  if (vertex) gl.deleteShader(vertex);
  if (fragment) gl.deleteShader(fragment);
  if (vertex && fragment) return program;
  if (program) gl.deleteProgram(program);
  return null;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const smoothstep = (value: number) => value * value * (3 - 2 * value);

function perWave(value: number | readonly number[], index: number, fallback: number) {
  return typeof value === 'number' ? value : value[index] ?? value.at(-1) ?? fallback;
}

function gradientStops(colors: readonly string[]) {
  const stops = colors
    .filter(color => /^#[\da-f]{6}$/i.test(color))
    .slice(0, 8)
    .map(color => [1, 3, 5].map(offset => (parseInt(color.slice(offset, offset + 2), 16) / 255) ** 2.2));
  return stops.length ? stops : [[1, 1, 1]];
}

function FloatingLines(props: FloatingLinesProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [enabled, setEnabled] = useState(() => window.matchMedia(MOTION_QUERY).matches);

  useEffect(() => {
    const media = window.matchMedia(MOTION_QUERY);
    const update = () => setEnabled(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!enabled || !container) return;
    const canvas = document.createElement('canvas');
    canvas.className = 'ledger-wave-canvas';
    const gl = canvas.getContext('webgl2', {
      alpha: true, premultipliedAlpha: true, depth: false, stencil: false,
      antialias: false, failIfMajorPerformanceCaveat: true, powerPreference: 'low-power',
    });
    if (!gl) return;
    const parallel = gl.getExtension('KHR_parallel_shader_compile');
    const linkedProgram = linkProgram(gl);
    if (!linkedProgram) { gl.getExtension('WEBGL_lose_context')?.loseContext(); return; }
    const program = linkedProgram;

    const waveData = new Float32Array(12);
    const shapeData = new Float32Array(12);
    const parallaxData = new Float32Array(12);
    const countData = new Int32Array(3);
    const lineData = new Float32Array(MAX_LINES * 3 * 4);
    const colorData = new Float32Array(MAX_LINES * 3 * 3);
    const mouseData = new Float32Array(6);
    const clickData = new Float32Array(MAX_CLICKS * 4);
    const lines: { phase: number; offset: number; slot: number }[] = [];
    const stops = gradientStops(props.linesGradient);
    const placements = [props.topWavePosition, props.middleWavePosition, props.bottomWavePosition];

    SHAPES.forEach((shape, index) => {
      const placement = placements[index];
      const shift = placement?.x ?? shape.x;
      const indexInPreset = props.enabledWaves.indexOf(WAVES[index]);
      const count = indexInPreset < 0 ? 0 : clamp(Math.round(perWave(props.lineCount, indexInPreset, 10)), 0, MAX_LINES);
      const distance = perWave(props.lineDistance, indexInPreset, 6) * 0.01;
      waveData.set([shift, placement?.y ?? shape.y, placement?.rotate ?? shape.rotation, 0], index * 4);
      shapeData.set([shape.offset, shape.step, shape.light, shape.flip], index * 4);
      parallaxData[index * 4 + 2] = shape.depth;
      countData[index] = count;
      for (let i = 0; i < count; i++) {
        const offset = shape.offset + shape.step * i;
        const along = distance * i + shift;
        const slot = index * MAX_LINES + i;
        lines.push({ phase: along + offset, offset, slot });
        lineData[slot * 4 + 3] = along;
        const gradientIndex = i / Math.max(count - 1, 1) * (stops.length - 1);
        const left = Math.floor(gradientIndex);
        const right = Math.min(left + 1, stops.length - 1);
        const weight = smoothstep(gradientIndex - left);
        for (let channel = 0; channel < 3; channel++) {
          colorData[slot * 3 + channel] = stops[left][channel] * (1 - weight) + stops[right][channel] * weight;
        }
      }
    });

    const uniforms: Record<string, Uniform> = {};
    const clicks: { x: number; y: number; at: number; spin: number }[] = [];
    let ready = false;
    let visible = false;
    let lost = false;
    let ratio = 0;
    let timer: number | null = null;
    let previousFrame: number | null = null;
    let age = 0;
    let mouseX = 0;
    let mouseY = 0;
    let panX = 0;
    let panY = 0;
    let influence = 0;
    let pointer: { clientX: number; clientY: number } | null = null;
    let direction = 1;

    function boxPosition(event: { clientX: number; clientY: number }, box: DOMRect) {
      const x = event.clientX - box.left;
      const y = event.clientY - box.top;
      if (!box.height || x < 0 || x > box.width || y < 0 || y > box.height) return null;
      return { x: (2 * x - box.width) / box.height, y: 2 * y / box.height - 1, nx: x / box.width - 0.5, ny: y / box.height - 0.5 };
    }

    function onPointerMove(event: PointerEvent) {
      if (!visible || document.hidden || event.pointerType === 'touch') return;
      if (pointer && event.clientX !== pointer.clientX) direction = event.clientX < pointer.clientX ? -1 : 1;
      pointer = { clientX: event.clientX, clientY: event.clientY };
    }

    function onPointerDown(event: PointerEvent) {
      if (!container || !visible || document.hidden || event.button !== 0) return;
      if (event.target instanceof Element && event.target.closest('a,button,input,textarea,select,[role="button"]')) return;
      const point = boxPosition(event, container.getBoundingClientRect());
      if (!point) return;
      clicks.unshift({ x: point.x, y: point.y, at: age, spin: direction });
      if (clicks.length > MAX_CLICKS) clicks.pop();
    }

    function clearPointer() { pointer = null; }

    function pause() {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      previousFrame = null;
    }

    function draw() {
      timer = null;
      if (!gl || !container || !visible || !ratio || document.hidden || lost) return;
      if (!ready) {
        if (parallel && !gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR)) {
          timer = window.setTimeout(draw, FRAME_INTERVAL);
          return;
        }
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
          lost = true;
          gl.deleteProgram(program);
          gl.getExtension('WEBGL_lose_context')?.loseContext();
          return;
        }
        gl.useProgram(program);
        for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
          const info = gl.getActiveUniform(program, i);
          if (info) uniforms[info.name.replace('[0]', '')] = gl.getUniformLocation(program, info.name);
        }
        gl.uniform4fv(uniforms.uWave, waveData);
        gl.uniform4fv(uniforms.uShape, shapeData);
        gl.uniform1iv(uniforms.uCount, countData);
        gl.uniform3fv(uniforms.uLineColor, colorData);
        gl.uniform1f(uniforms.uGlow, props.glow);
        gl.uniform1f(uniforms.uFocus, props.depthOfField);
        gl.uniform1f(uniforms.uEdgeFade, props.edgeFade);
        gl.uniform1f(uniforms.uBendRadius, Math.max(0.1, props.bendRadius) * 0.09);
        gl.uniform1f(uniforms.uBendStrength, props.bendStrength * 2.5);
        gl.uniform1f(uniforms.uLight, Number(props.lightMode ?? false));
        gl.uniform1f(uniforms.uStyle, props.lineStyle === 'dashed' ? 2 : props.lineStyle === 'dotted' ? 1 : 0);
        ready = true;
      }

      const now = performance.now();
      const dt = previousFrame === null ? 0 : Math.min((now - previousFrame) / 1000, 0.15);
      previousFrame = now;
      age += dt;
      const reveal = props.intro ? smoothstep(Math.min(1, age / 1.8)) : 1;
      const time = age * props.animationSpeed;
      const currentPointer = pointer;
      const point = currentPointer ? boxPosition(currentPointer, container.getBoundingClientRect()) : null;
      const follow = 1 - (1 - clamp(props.mouseDamping ?? 0.05, 0, 1)) ** (dt * 60);
      if (point) {
        mouseX += (point.x - mouseX) * follow;
        mouseY += (point.y - mouseY) * follow;
      }
      influence += ((point && props.interactive ? 1 : 0) - influence) * follow;
      panX += ((point && props.parallax ? point.nx * props.parallaxStrength : 0) - panX) * follow;
      panY += ((point && props.parallax ? point.ny * props.parallaxStrength : 0) - panY) * follow;

      SHAPES.forEach((shape, index) => {
        const px = panX * shape.drift;
        const py = panY * shape.drift;
        parallaxData[index * 4] = px;
        parallaxData[index * 4 + 1] = py;
        const x = mouseX + px;
        const y = mouseY + py;
        const angle = waveData[index * 4 + 2] * Math.log1p(Math.hypot(x, y));
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        mouseData[index * 2] = (x * cos + y * sin) * (shape.flip ? -1 : 1);
        mouseData[index * 2 + 1] = y * cos - x * sin;
      });
      for (const line of lines) {
        const phase = line.phase + time * 0.1;
        const slot = line.slot * 4;
        lineData[slot] = Math.cos(phase);
        lineData[slot + 1] = Math.sin(phase);
        lineData[slot + 2] = Math.sin(line.offset + time * 0.2) * 0.3 * props.amplitude * reveal;
      }
      clickData.fill(0);
      for (let i = 0; i < clicks.length; i++) {
        const click = clicks[i];
        const elapsed = age - click.at;
        if (elapsed <= 4) clickData.set([click.x, click.y, elapsed, click.spin], i * 4);
      }

      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(uniforms.uResolution, canvas.width, canvas.height);
      gl.uniform1f(uniforms.uRatio, ratio);
      gl.uniform1f(uniforms.uHaloReach, 11 * ratio * Math.log1p(160 * props.glow));
      gl.uniform1f(uniforms.uWidth, Math.max(0.1, props.lineWidth) * 0.5 * ratio);
      gl.uniform1f(uniforms.uSpacing, (props.lineStyle === 'dashed' ? 22 : 9) * ratio);
      gl.uniform4fv(uniforms.uParallax, parallaxData);
      gl.uniform4fv(uniforms.uLine, lineData);
      gl.uniform2fv(uniforms.uMouseWarp, mouseData);
      gl.uniform4fv(uniforms.uClicks, clickData);
      gl.uniform1f(uniforms.uInfluence, influence);
      gl.uniform1f(uniforms.uBrightness, props.brightness * reveal);
      gl.uniform1f(uniforms.uOpacity, reveal);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!canvas.dataset.ready) canvas.dataset.ready = 'true';
      timer = window.setTimeout(draw, FRAME_INTERVAL);
    }

    function updatePlayback() {
      if (!visible || !ratio || document.hidden || lost) pause();
      else if (timer === null) timer = window.setTimeout(draw, 0);
    }

    function onContextLost() {
      lost = true;
      pause();
      delete canvas.dataset.ready;
    }

    const resize = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      const scale = Math.min(0.75, MAX_WIDTH / Math.max(width, 1), MAX_HEIGHT / Math.max(height, 1));
      canvas.width = Math.max(1, Math.floor(width * scale));
      canvas.height = Math.max(1, Math.floor(height * scale));
      ratio = width > 0 && height > 0 ? canvas.width / width : 0;
      updatePlayback();
    });
    const intersection = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      updatePlayback();
    });
    resize.observe(canvas);
    intersection.observe(canvas);
    document.addEventListener('visibilitychange', updatePlayback);
    canvas.addEventListener('webglcontextlost', onContextLost);
    if (props.interactive || props.parallax) {
      window.addEventListener('pointermove', onPointerMove, { passive: true });
      document.documentElement.addEventListener('pointerleave', clearPointer);
    }
    if (props.clickSwirl) window.addEventListener('pointerdown', onPointerDown, { passive: true });
    container.append(canvas);

    return () => {
      pause();
      resize.disconnect();
      intersection.disconnect();
      document.removeEventListener('visibilitychange', updatePlayback);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      window.removeEventListener('pointermove', onPointerMove);
      document.documentElement.removeEventListener('pointerleave', clearPointer);
      window.removeEventListener('pointerdown', onPointerDown);
      canvas.remove();
      gl.deleteProgram(program);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    };
  }, [enabled, props]);

  return <div ref={containerRef} className="absolute inset-0" />;
}

export default memo(FloatingLines);
