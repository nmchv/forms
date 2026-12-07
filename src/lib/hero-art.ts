// Живой фон главной страницы: «ответы» — точки, которые плавно дрейфуют и соединяются линиями.
// Время от времени по сети пробегает волна, как будто приходят новые результаты; курсор притягивает точки,
// нажатие запускает волну. Цвета берутся из CSS-переменных темы. Анимация стоит, когда блок не виден,
// вкладка скрыта или в системе включено «уменьшить движение» (тогда рисуется один спокойный кадр).

interface Dot { x: number; y: number; vx: number; vy: number; r: number; glow: number; ring: boolean }
interface Pulse { x: number; y: number; r: number; max: number; speed: number }

const LINK = 150;            // расстояние, на котором точки соединяются линией
const POINTER_RADIUS = 190;  // радиус притяжения курсора
const MAX_SPEED = 0.04;      // пикселей в миллисекунду

const random = (min: number, max: number) => min + Math.random() * (max - min);

export function startHeroArt(canvas: HTMLCanvasElement, host: HTMLElement): () => void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};

  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const dots: Dot[] = [];
  const pulses: Pulse[] = [];
  const pointer = { x: 0, y: 0, active: false };
  let width = 1;
  let height = 1;
  let raf = 0;
  let last = 0;
  let nextPulse = 700;
  let onScreen = true;
  let running = false;
  let colors = readColors();

  function readColors() {
    const style = getComputedStyle(document.documentElement);
    const pick = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
    return { accent: pick('--color-accent', '#5b8def'), soft: pick('--color-accent-hover', '#a5c4ff') };
  }

  function makeDot(index: number): Dot {
    const angle = Math.random() * Math.PI * 2;
    const speed = random(0.008, 0.026);
    return {
      x: random(0, width), y: random(0, height),
      vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
      r: random(1.2, 2.6), glow: 0, ring: index % 9 === 0,
    };
  }

  function resize() {
    const rect = host.getBoundingClientRect();
    width = Math.max(1, Math.round(rect.width));
    height = Math.max(1, Math.round(rect.height));
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx!.setTransform(ratio, 0, 0, ratio, 0, 0);
    const target = Math.max(24, Math.min(84, Math.round((width * height) / 16000)));
    while (dots.length < target) dots.push(makeDot(dots.length));
    dots.length = Math.min(dots.length, target);
    for (const dot of dots) {
      dot.x = Math.min(dot.x, width);
      dot.y = Math.min(dot.y, height);
    }
  }

  function spawnPulse(x: number, y: number) {
    if (pulses.length >= 4) pulses.shift();
    pulses.push({ x, y, r: 0, max: random(260, 380), speed: random(0.16, 0.24) });
  }

  function step(dt: number) {
    const decay = Math.pow(0.9965, dt);
    for (const dot of dots) {
      if (pointer.active) {
        const dx = pointer.x - dot.x;
        const dy = pointer.y - dot.y;
        const dist = Math.hypot(dx, dy);
        if (dist < POINTER_RADIUS && dist > 1) {
          const near = 1 - dist / POINTER_RADIUS;
          const pull = near * 0.00006 * dt;
          dot.vx += (dx / dist) * pull;
          dot.vy += (dy / dist) * pull;
          dot.glow = Math.max(dot.glow, near * 0.6);
        }
      }
      const speed = Math.hypot(dot.vx, dot.vy);
      if (speed > MAX_SPEED) {
        dot.vx = (dot.vx / speed) * MAX_SPEED;
        dot.vy = (dot.vy / speed) * MAX_SPEED;
      }
      dot.x += dot.vx * dt;
      dot.y += dot.vy * dt;
      if (dot.x < -10) dot.x = width + 10; else if (dot.x > width + 10) dot.x = -10;
      if (dot.y < -10) dot.y = height + 10; else if (dot.y > height + 10) dot.y = -10;
      dot.glow *= decay;
    }

    for (let i = pulses.length - 1; i >= 0; i--) {
      const pulse = pulses[i];
      pulse.r += pulse.speed * dt;
      if (pulse.r > pulse.max) { pulses.splice(i, 1); continue; }
      for (const dot of dots) {
        if (Math.abs(Math.hypot(dot.x - pulse.x, dot.y - pulse.y) - pulse.r) < 14) dot.glow = 1;
      }
    }

    nextPulse -= dt;
    if (nextPulse <= 0 && dots.length) {
      const dot = dots[Math.floor(Math.random() * dots.length)];
      spawnPulse(dot.x, dot.y);
      nextPulse = random(1600, 3200);
    }
  }

  function draw() {
    const c = ctx!;
    c.clearRect(0, 0, width, height);
    c.lineWidth = 1;

    c.strokeStyle = colors.accent;
    for (let i = 0; i < dots.length; i++) {
      const a = dots[i];
      for (let j = i + 1; j < dots.length; j++) {
        const b = dots[j];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const d2 = dx * dx + dy * dy;
        if (d2 > LINK * LINK) continue;
        const k = 1 - Math.sqrt(d2) / LINK;
        c.globalAlpha = Math.min(0.9, k * k * 0.34 + ((a.glow + b.glow) / 2) * k * 0.5);
        c.beginPath();
        c.moveTo(a.x, a.y);
        c.lineTo(b.x, b.y);
        c.stroke();
      }
    }

    for (const dot of dots) {
      if (dot.glow > 0.08) {
        c.globalAlpha = dot.glow * 0.16;
        c.fillStyle = colors.soft;
        c.beginPath();
        c.arc(dot.x, dot.y, dot.r * 5, 0, Math.PI * 2);
        c.fill();
      }
      c.globalAlpha = 0.38 + dot.glow * 0.55;
      c.fillStyle = dot.glow > 0.3 ? colors.soft : colors.accent;
      c.beginPath();
      c.arc(dot.x, dot.y, dot.r * (1 + dot.glow * 0.7), 0, Math.PI * 2);
      c.fill();
      if (dot.ring) {
        c.globalAlpha = 0.3 + dot.glow * 0.4;
        c.strokeStyle = colors.accent;
        c.beginPath();
        c.arc(dot.x, dot.y, dot.r + 4.5, 0, Math.PI * 2);
        c.stroke();
      }
    }

    c.strokeStyle = colors.soft;
    for (const pulse of pulses) {
      c.globalAlpha = 0.2 * (1 - pulse.r / pulse.max);
      c.beginPath();
      c.arc(pulse.x, pulse.y, pulse.r, 0, Math.PI * 2);
      c.stroke();
    }
    c.globalAlpha = 1;
  }

  function frame(now: number) {
    raf = 0;
    if (!running) return;
    const dt = Math.min(48, now - last || 16);
    last = now;
    step(dt);
    draw();
    raf = requestAnimationFrame(frame);
  }

  function update() {
    const shouldRun = onScreen && !document.hidden && !motion.matches;
    if (shouldRun && !running) {
      running = true;
      last = performance.now();
      raf = requestAnimationFrame(frame);
    } else if (!shouldRun && running) {
      running = false;
      cancelAnimationFrame(raf);
      raf = 0;
    }
    if (!shouldRun) draw();
  }

  const toLocal = (event: PointerEvent) => {
    const rect = host.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const onMove = (event: PointerEvent) => {
    if (event.pointerType === 'touch') return;
    Object.assign(pointer, toLocal(event), { active: true });
  };
  const onLeave = () => { pointer.active = false; };
  const onDown = (event: PointerEvent) => {
    const { x, y } = toLocal(event);
    spawnPulse(x, y);
  };
  const onTheme = () => { colors = readColors(); if (!running) draw(); };

  const resizeObserver = new ResizeObserver(() => { resize(); if (!running) draw(); });
  const visibilityObserver = new IntersectionObserver((entries) => {
    onScreen = entries.some((entry) => entry.isIntersecting);
    update();
  });

  resize();
  draw();
  canvas.classList.add('is-ready');
  resizeObserver.observe(host);
  visibilityObserver.observe(host);
  host.addEventListener('pointermove', onMove);
  host.addEventListener('pointerleave', onLeave);
  host.addEventListener('pointerdown', onDown);
  document.addEventListener('visibilitychange', update);
  window.addEventListener('nmchv:themechange', onTheme);
  motion.addEventListener('change', update);
  update();

  return () => {
    running = false;
    cancelAnimationFrame(raf);
    resizeObserver.disconnect();
    visibilityObserver.disconnect();
    host.removeEventListener('pointermove', onMove);
    host.removeEventListener('pointerleave', onLeave);
    host.removeEventListener('pointerdown', onDown);
    document.removeEventListener('visibilitychange', update);
    window.removeEventListener('nmchv:themechange', onTheme);
    motion.removeEventListener('change', update);
  };
}
