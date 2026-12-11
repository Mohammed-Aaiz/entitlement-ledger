import { useEffect, useRef, useState } from 'react';

const MAX_WIDTH = 720;
const MAX_HEIGHT = 450;
const FRAME_INTERVAL = 1000 / 12;
const MOTION_QUERY = '(min-width: 768px) and (prefers-reduced-motion: no-preference)';

const vertexShader = `#version 300 es
void main() {
  vec2 position = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(position * 2.0 - 1.0, 0.0, 1.0);
}
`;

const fragmentShader = `#version 300 es
precision highp float;

uniform float uTime;
uniform vec2 uResolution;
out vec4 pixel;

const int LINE_COUNT = 6;
const vec3 PINK = vec3(233.0, 69.0, 245.0) / 255.0;
const vec3 GRAY = vec3(111.0) / 255.0;
const vec3 DARK_GRAY = vec3(106.0) / 255.0;

mat2 rotate(float angle) {
  return mat2(cos(angle), sin(angle), -sin(angle), cos(angle));
}

vec3 waveBand(vec2 uv, float start, float spacing) {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < LINE_COUNT; ++i) {
    float line = float(i);
    float t = line / float(LINE_COUNT - 1);
    vec3 color = t < 0.5 ? mix(PINK, GRAY, t * 2.0) : mix(GRAY, DARK_GRAY, t * 2.0 - 1.0);
    float phase = start + spacing * line;
    float amplitude = sin(phase + uTime * 0.2) * 0.3;
    float displacement = sin(uv.x + line * 0.08 + phase + uTime * 0.1) * amplitude;
    float distance = abs(uv.y - displacement) + 0.01;
    sum += color * 0.5 * (0.0175 / distance + 0.01);
  }
  return sum * (8.0 / float(LINE_COUNT));
}

void main() {
  vec2 uv = (2.0 * gl_FragCoord.xy - uResolution) / uResolution.y;
  uv.y *= -1.0;
  float radius = log(length(uv) + 1.0);
  vec2 top = uv * rotate(-0.4 * radius);
  top.x *= -1.0;
  vec3 color = waveBand(uv * rotate(-radius) + vec2(2.0, -0.7), 1.5, 0.2) * 0.2;
  color += waveBand(uv * rotate(0.2 * radius) + vec2(5.0, 0.0), 2.0, 0.15);
  color += waveBand(top + vec2(10.0, 0.5), 1.0, 0.2) * 0.1;

  float magnitude = max(color.r, max(color.g, color.b));
  float alpha = smoothstep(0.24, 0.95, magnitude);
  vec3 chroma = mix(vec3(1.0), color / max(magnitude, 1e-5), 0.58);
  pixel = vec4(chroma * alpha, alpha);
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  gl.deleteShader(shader);
  return null;
}

export default function FloatingLines() {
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
      alpha: true,
      antialias: false,
      depth: false,
      failIfMajorPerformanceCaveat: true,
      powerPreference: 'low-power',
      premultipliedAlpha: false,
    });
    if (!gl) return;

    const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexShader);
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentShader);
    const program = vertex && fragment ? gl.createProgram() : null;
    if (program && vertex && fragment) {
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      gl.linkProgram(program);
    }
    if (vertex) gl.deleteShader(vertex);
    if (fragment) gl.deleteShader(fragment);
    if (!program || !gl.getProgramParameter(program, gl.LINK_STATUS)) {
      if (program) gl.deleteProgram(program);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      return;
    }

    gl.useProgram(program);
    const timeLocation = gl.getUniformLocation(program, 'uTime');
    const resolutionLocation = gl.getUniformLocation(program, 'uResolution');
    let visible = false;
    let lost = false;
    let timer: number | null = null;
    let previousFrame: number | null = null;
    let animationTime = 0;

    function pause() {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      previousFrame = null;
    }

    function draw() {
      timer = null;
      if (!visible || document.hidden || lost || !canvas || !gl) return;
      const now = performance.now();
      if (previousFrame !== null) animationTime += Math.min(now - previousFrame, 150);
      previousFrame = now;
      gl.uniform1f(timeLocation, animationTime / 1000);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!canvas.dataset.ready) canvas.dataset.ready = 'true';
      timer = window.setTimeout(draw, FRAME_INTERVAL);
    }

    function updatePlayback() {
      if (!visible || document.hidden || lost) pause();
      else if (timer === null) timer = window.setTimeout(draw, 0);
    }

    function onContextLost() {
      lost = true;
      pause();
      if (canvas) delete canvas.dataset.ready;
    }

    const resize = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      const scale = Math.min(0.75, MAX_WIDTH / Math.max(width, 1), MAX_HEIGHT / Math.max(height, 1));
      canvas.width = Math.max(1, Math.floor(width * scale));
      canvas.height = Math.max(1, Math.floor(height * scale));
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(resolutionLocation, canvas.width, canvas.height);
    });
    const intersection = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      updatePlayback();
    });
    resize.observe(canvas);
    intersection.observe(canvas);
    document.addEventListener('visibilitychange', updatePlayback);
    canvas.addEventListener('webglcontextlost', onContextLost);
    container.append(canvas);

    return () => {
      pause();
      resize.disconnect();
      intersection.disconnect();
      document.removeEventListener('visibilitychange', updatePlayback);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.remove();
      gl.deleteProgram(program);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    };
  }, [enabled]);

  return <div ref={containerRef} className="absolute inset-0" />;
}
