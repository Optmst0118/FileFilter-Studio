'use strict';

// Show the CSS surfaces and interactive controls before compiling WebGL shaders.
requestAnimationFrame(() => requestIdleCallback(startMetal, { timeout: 750 }));

function startMetal() {
  const root = document.documentElement;
  const page = document.getElementById('inbox');
  const atlas = document.createElement('canvas');
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

  const orange = getComputedStyle(root).getPropertyValue('--hardware-orange').trim();
  const sourceColor = [1, 3, 5].map((index) => parseInt(orange.slice(index, index + 2), 16) / 255);

  // Color, fine grain, key-light reflection, roughness, and signed relief.
  const finishes = {
    shell:    [[.735, .738, .730], .023, .18, 18, 1],
    recess:   [[.126, .130, .129], .006, .015, 22, -1],
    keybed:   [[.29, .304, .300], .010, .047, 24, -1],
    well:     [[.37, .384, .372], .011, .085, 25, -2],
    key:      [[.828, .833, .823], .011, .136, 23, 1],
    dial:     [[.793, .799, .785], .013, .165, 20, 2],
    thumb:    [[.752, .761, .746], .021, .185, 22, 1],
    graphite: [[.341, .350, .365], .019, .118, 23, 1],
    loaded:   [[.366, .374, .389], .019, .127, 23, 1],
    orange:   [sourceColor, .036, .24, 22, 1],
    red:      [[.544, .224, .202], .019, .115, 24, 1],
  };
  const profiles = [
    ['.workbench-shell, .instrument', 'shell'],
    ['.workbench-recess, .instrument-screen, .flow-file-drawer', 'recess'],
    ['.hardware-keybed', 'keybed'],
    ['.hardware-key', 'key'],
    ['.particle-thumb', 'thumb'],
    ['.dial', 'well'],
    ['.dial-cap', 'dial'],
    ['.flow-source', 'orange'],
    ['.flow-trash', 'red'],
    ['.flow-target-row[data-loaded] .flow-target', 'loaded'],
    ['.flow-target, .flow-pending, .folder-tree', 'graphite'],
  ];
  const selector = profiles.map(([selector]) => selector).join(',');
  const layers = new Map();

  const vertexSource = `#version 300 es
    in vec2 position;
    void main() { gl_Position = vec4(position, 0., 1.); }
  `;
  const fragmentSource = `#version 300 es
    precision highp float;
    uniform vec2 tile, tileSize, surfaceSize, worldCenter, keyPosition;
    uniform float radius, lightHeight, state, anodized, cornerPeak;
    uniform bool capsule;
    uniform vec2 rotation;
    uniform vec3 base;
    uniform vec4 finish, cornerCoefficients;
    out vec4 pixel;

    float hash(vec2 p) {
      vec3 v = fract(vec3(p.xyx) * .1031);
      v += dot(v, v.yzx + 33.33);
      return fract((v.x + v.y) * v.z);
    }

    vec2 toWorld(vec2 p) {
      return vec2(rotation.x * p.x - rotation.y * p.y,
                  rotation.y * p.x + rotation.x * p.y);
    }

    vec2 curveAt(float t) {
      vec4 b = cornerCoefficients;
      return vec2(((b.x * t + b.y) * t + b.z) * t, b.w * t * t * t);
    }

    vec2 curveTangent(float t) {
      vec4 b = cornerCoefficients;
      return vec2((3. * b.x * t + 2. * b.y) * t + b.z, 3. * b.w * t * t);
    }

    // Distance and normal come from the same pair of reflected cubics
    // that clip the face and define the inset outline.
    void continuousEdge(vec2 local, vec2 halfSize, out float distance, out vec2 outward) {
      vec2 q = abs(local) - halfSize + radius;
      bool horizontal = q.x >= q.y;
      vec2 ordered = horizontal ? q.yx : q;
      vec2 normal = vec2(0., 1.);
      distance = radius - ordered.y;
      if (radius > 0. && ordered.x > 0.) {
        float x = min(cornerPeak, ordered.x / radius);
        float t = x / cornerPeak;
        for (int i = 0; i < 5; ++i) {
          t = clamp(t - (curveAt(t).x - x) / curveTangent(t).x, 0., 1.);
        }
        vec2 tangent = curveTangent(t);
        normal = normalize(tangent.yx);
        distance = (radius * (1. - curveAt(t).y) - ordered.y) * normal.y;
      }
      outward = (horizontal ? normal.yx : normal) * sign(local);
    }

    void main() {
      vec2 halfSize = surfaceSize * .5;
      vec2 p = (gl_FragCoord.xy - tile) * surfaceSize / tileSize;
      p.y = surfaceSize.y - p.y;
      vec2 local = p - halfSize;
      float distance;
      vec2 outward;
      if (capsule || abs(finish.w) > 1.5) {
        float endRadius = min(halfSize.x, halfSize.y);
        float reach = capsule ? halfSize.x - endRadius : 0.;
        vec2 fromAxis = local - vec2(clamp(local.x, -reach, reach), 0.);
        distance = endRadius - length(fromAxis);
        outward = normalize(fromAxis + vec2(.0001));
      } else {
        continuousEdge(local, halfSize, distance, outward);
      }
      float press = max(-state, 0.);
      float lip = 1. - smoothstep(.16, 1.9, distance);
      float relief = mix(finish.w < 0. ? -.44 : .48, -.46, press);
      vec2 slope = outward * lip * relief;
      slope += step(1.5, finish.w) * local / max(halfSize, vec2(1.)) * .115;

      float bead = hash(floor(p * 1.64)) - .5;
      float brushing = hash(floor(vec2(p.x * .22, p.y * 1.9))) - .5;
      float grain = mix(.85 * bead + .15 * brushing, .65 * bead + .35 * brushing, anodized);
      slope += vec2(bead, brushing) * finish.x * mix(.42, .68, anodized);

      vec3 normal = normalize(vec3(toWorld(slope), 1.));
      vec3 key = normalize(vec3(keyPosition - worldCenter - toWorld(local), lightHeight));
      vec3 halfVector = normalize(key + vec3(0., 0., 1.));
      float diffuse = max(dot(normal, key), 0.);
      float overhead = max(dot(normal, normalize(vec3(-.35, -.67, 1.))), 0.);
      float fill = max(dot(normal, normalize(vec3(.69, .24, 1.))), 0.);
      float ambient = .853 + .085 * overhead + .054 * fill;
      float reflection = pow(max(dot(normal, halfVector), 0.), finish.z);
      float edgeLight = max(0., dot(toWorld(outward), key.xy)) * lip;
      float contact = exp(-max(0., distance) * .72);
      float shadow = finish.w < 0. ? .042 : .01;
      float dyeDepth = mix(1., .78 + .18 * (1. - p.y / surfaceSize.y), anodized);
      vec3 specular = mix(vec3(1., .978, .951), vec3(1., .64, .32), anodized);
      vec3 color = base * dyeDepth * (ambient + .058 * diffuse + .07 * max(state, 0.) - .12 * press)
                 + specular * finish.y * reflection * (1. - .48 * press)
                 + vec3(grain * finish.x);
      color += specular * edgeLight * .105 * (1. - press);
      color -= lip * shadow + contact * press * .074;
      pixel = vec4(clamp(color, 0., 1.), 1.);
    }
  `;

  const gl = atlas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, stencil: false,
    preserveDrawingBuffer: true, failIfMajorPerformanceCaveat: true,
  });
  let pressed;
  let requestLight = () => {};

  function setPressed(button) {
    if (pressed === button) return;
    pressed?.removeAttribute('data-metal-pressed');
    pressed = button;
    pressed?.setAttribute('data-metal-pressed', '');
    requestLight();
  }

  const pushable = '.hardware-key, .flow-source, .flow-target, .flow-pending, .particle-switch';
  function markPress(event) {
    const button = event.target.closest?.(pushable);
    if (button && !button.disabled) setPressed(button);
  }

  page.addEventListener('pointerdown', (event) => {
    if (event.button === 0 && event.isPrimary) markPress(event);
  });
  for (const type of ['pointerup', 'pointercancel', 'blur']) {
    window.addEventListener(type, () => setPressed(null), { capture: true });
  }
  page.addEventListener('keydown', (event) => {
    if (!event.repeat && (event.key === ' ' || event.key === 'Enter')) markPress(event);
  });
  window.addEventListener('keyup', (event) => {
    if (event.key === ' ' || event.key === 'Enter') setPressed(null);
  }, { capture: true });
  page.addEventListener('focusout', (event) => {
    if (event.target === pressed) setPressed(null);
  });
  page.addEventListener('dragstart', () => setPressed(null));
  if (!gl) return;

  let program;
  let uniforms;
  let surfaces = [];
  let geometryDirty = true;
  let frame = 0;
  let scale = 1;
  let target;
  let light;
  let cameraMoving = false;
  let sidebarMoving = false;
  let dragging = false;
  let settleCamera;

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    return shader;
  }

  function setup() {
    program = gl.createProgram();
    const shaders = [compile(gl.VERTEX_SHADER, vertexSource), compile(gl.FRAGMENT_SHADER, fragmentSource)];
    shaders.forEach((shader) => gl.attachShader(program, shader));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    shaders.forEach((shader) => gl.deleteShader(shader));
    gl.useProgram(program);
    gl.disable(gl.DITHER);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const index = gl.getAttribLocation(program, 'position');
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, 2, gl.FLOAT, false, 0, 0);
    uniforms = Object.fromEntries(['tile', 'tileSize', 'surfaceSize', 'worldCenter', 'keyPosition', 'radius',
      'lightHeight', 'rotation', 'state', 'base', 'finish', 'anodized', 'capsule', 'cornerCoefficients', 'cornerPeak'].map((name) => [name, gl.getUniformLocation(program, name)]));
    gl.uniform4fv(uniforms.cornerCoefficients, continuousCorners.curve);
    gl.uniform1f(uniforms.cornerPeak, continuousCorners.peak);
  }

  function request() {
    if (!frame && !dragging && !cameraMoving && !sidebarMoving && !document.hidden && !page.hidden && !gl.isContextLost()) frame = requestAnimationFrame(draw);
  }

  function invalidate() {
    geometryDirty = true;
    request();
  }

  const sizeObserver = new ResizeObserver(invalidate);
  const layoutObserver = new MutationObserver((records) => {
    if (records.some((record) => !(record.target instanceof SVGElement) && (record.type === 'attributes'
      || [...record.addedNodes, ...record.removedNodes].some((node) => node instanceof HTMLElement
        && node.nodeName !== 'CANVAS')))) invalidate();
  });

  function measure() {
    geometryDirty = false;
    const elements = new Set(page.querySelectorAll(selector));
    for (const [element] of layers) {
      if (elements.has(element)) continue;
      sizeObserver.unobserve(element);
      layers.delete(element);
    }
    const limit = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), 4096);
    scale = Math.min(devicePixelRatio, 1.25, (limit - 1) / Math.max(innerWidth, innerHeight));
    surfaces = [];
    let x = 0;
    let y = 0;
    let row = 0;
    let usedWidth = 0;
    const routeStage = document.getElementById('flow-stage').getBoundingClientRect();
    const routeBoard = document.getElementById('flow-board').getBoundingClientRect();
    const routeTop = Math.max(routeStage.top, routeBoard.top);
    const routeBottom = routeBoard.bottom;
    for (const element of elements) {
      if (!element.getClientRects().length) continue;
      const bounds = element.getBoundingClientRect();
      if (element.closest('.flow-target-bank') && (bounds.top >= routeBottom || bounds.bottom <= routeTop
        || bounds.left >= routeBoard.right || bounds.right <= routeBoard.left)) continue;
      const style = getComputedStyle(element);
      if (style.visibility !== 'visible') continue;
      const { width, height, radius } = continuousCorners.geometry(element, style);
      if (!width || !height) continue;
      const pixelsWide = Math.max(1, Math.round(width * scale));
      const pixelsHigh = Math.max(1, Math.round(height * scale));
      if (x + pixelsWide > limit) { x = 0; y += row; row = 0; }
      if (y + pixelsHigh > limit) break;

      let layer = layers.get(element);
      if (!layer) {
        const canvas = document.createElement('canvas');
        canvas.className = 'metal-light';
        canvas.setAttribute('aria-hidden', 'true');
        const context = canvas.getContext('2d', { alpha: false });
        if (!context) continue;
        layer = { canvas, context };
        element.prepend(canvas);
        sizeObserver.observe(element);
        layers.set(element, layer);
      }
      if (layer.canvas.width !== pixelsWide) layer.canvas.width = pixelsWide;
      if (layer.canvas.height !== pixelsHigh) layer.canvas.height = pixelsHigh;
      const profile = profiles.find(([selector]) => element.matches(selector))[1];
      surfaces.push({ element, layer, profile, x, y, pixelsWide, pixelsHigh, width, height,
        centerX: bounds.left + bounds.width / 2, centerY: bounds.top + bounds.height / 2,
        radius });
      x += pixelsWide;
      row = Math.max(row, pixelsHigh);
      usedWidth = Math.max(usedWidth, x);
    }
    if (atlas.width !== usedWidth) atlas.width = Math.max(1, usedWidth);
    if (atlas.height !== y + row) atlas.height = Math.max(1, y + row);
  }

  function draw() {
    frame = 0;
    if (dragging || cameraMoving || sidebarMoving || document.hidden || page.hidden || gl.isContextLost()) return;
    if (geometryDirty) measure();
    if (!surfaces.length) return;
    const [targetX, targetY] = target || [innerWidth * .25, innerHeight * .16];
    if (!light || reduceMotion.matches) light = [targetX, targetY];
    const dx = targetX - light[0];
    const dy = targetY - light[1];
    const moving = Math.abs(dx) + Math.abs(dy) > 1;
    light = moving ? [light[0] + dx * .28, light[1] + dy * .28] : [targetX, targetY];

    gl.uniform2fv(uniforms.keyPosition, light);
    gl.uniform1f(uniforms.lightHeight, Math.min(520, Math.max(285, innerWidth * .38)));
    for (const surface of surfaces) {
      const { element, x, y, pixelsWide, pixelsHigh, width, height, radius, centerX, centerY } = surface;
      const bottom = atlas.height - y - pixelsHigh;
      let rotation = [1, 0];
      if (surface.profile === 'dial') {
        const matrix = new DOMMatrixReadOnly(getComputedStyle(element).transform);
        rotation = [matrix.a, matrix.b];
      }
      const [base, ...finish] = finishes[surface.profile];
      const held = pressed?.contains(element)
        || element.matches('[data-dragging] > .dial-cap');
      const state = held ? -1
        : element.matches('.drag-over, [aria-pressed="true"]') ? .45
        : element.matches('button:hover') ? .25 : 0;
      gl.viewport(x, bottom, pixelsWide, pixelsHigh);
      gl.uniform2f(uniforms.tile, x, bottom);
      gl.uniform2f(uniforms.tileSize, pixelsWide, pixelsHigh);
      gl.uniform2f(uniforms.surfaceSize, width, height);
      gl.uniform2f(uniforms.worldCenter, centerX, centerY);
      gl.uniform2fv(uniforms.rotation, rotation);
      gl.uniform1f(uniforms.radius, radius);
      gl.uniform1f(uniforms.state, state);
      gl.uniform1f(uniforms.anodized, Number(surface.profile === 'orange'));
      gl.uniform1i(uniforms.capsule, Number(surface.profile === 'thumb'));
      gl.uniform3fv(uniforms.base, base);
      gl.uniform4fv(uniforms.finish, finish);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    for (const { layer, x, y, pixelsWide, pixelsHigh } of surfaces) {
      layer.context.drawImage(atlas, x, y, pixelsWide, pixelsHigh, 0, 0, pixelsWide, pixelsHigh);
    }
    if (root.dataset.metalRenderer !== 'webgl2') root.dataset.metalRenderer = 'webgl2';
    if (moving) request();
  }

  try { setup(); } catch (_) { return; }
  requestLight = request;
  sizeObserver.observe(page);
  layoutObserver.observe(page, { childList: true, subtree: true, attributes: true,
    attributeFilter: ['hidden', 'class', 'aria-pressed', 'aria-checked', 'data-loaded', 'data-dragging', 'disabled'] });
  page.addEventListener('scroll', invalidate, { capture: true, passive: true });
  // Move the painted material with its card and refresh lighting once the camera settles.
  page.addEventListener('flow-camera-change', () => {
    cameraMoving = true;
    clearTimeout(settleCamera);
    settleCamera = setTimeout(() => {
      cameraMoving = false;
      invalidate();
    }, 110);
  });
  // Moving the connector and drag ghost does not need a full lighting pass.
  page.addEventListener('dragstart', event => { dragging = !event.defaultPrevented; });
  function resumeLighting() {
    if (!dragging) return;
    dragging = false;
    invalidate();
  }
  window.addEventListener('dragend', resumeLighting, true);
  window.addEventListener('drop', resumeLighting, true);
  window.addEventListener('blur', resumeLighting);
  document.addEventListener('sidebar-motion-start', () => { sidebarMoving = true; });
  document.addEventListener('sidebar-motion-end', () => {
    sidebarMoving = false;
    invalidate();
  });
  page.addEventListener('transitionend', (event) => {
    if ((event.propertyName === 'transform' && event.target.matches('.particle-slider'))
        || (event.propertyName === 'padding-right' && event.target.matches('.flow-stage'))) invalidate();
  });
  window.addEventListener('resize', invalidate, { passive: true });
  window.addEventListener('pointermove', (event) => {
    if (reduceMotion.matches || event.pointerType === 'touch') return;
    target = [event.clientX, event.clientY];
    request();
  }, { passive: true });
  function restLight() { target = undefined; request(); }

  document.documentElement.addEventListener('pointerleave', restLight);
  window.addEventListener('blur', restLight);
  reduceMotion.addEventListener('change', restLight);
  document.addEventListener('visibilitychange', invalidate);
  atlas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    delete root.dataset.metalRenderer;
  });
  atlas.addEventListener('webglcontextrestored', () => {
    try { setup(); invalidate(); } catch (_) { /* Keep the CSS finish. */ }
  });
  request();
}
