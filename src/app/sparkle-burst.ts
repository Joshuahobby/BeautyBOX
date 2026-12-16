// Start on the rim of the numbers and let the glitter fan out and fall.
function scatter(scene: HTMLElement, full: boolean) {
  // Bound the number of active particles even on repeated clicks/key repeats.
  if (scene.childElementCount > 80) return;
  const radius = scene.clientHeight * 0.52;
  for (let i = 0; i < (full ? 64 : 24); i++) {
    const angle = 2 * Math.PI * Math.random();
    const reach = (0.5 + Math.random()) * (full ? 1.7 : 0.85);
    const x = Math.cos(angle) * radius;
    const y = Math.sin(angle) * radius * 0.7;
    const size = 0.15 + Math.random() ** 3;
    const star = document.createElement("i");
    scene.append(star);
    const travel = (t: number) => {
      const distance = 1 - (1 - t) ** 2;
      const dx = x * (1 + reach * distance);
      const dy = y * (1 + reach * distance) + radius * t * (t - 1.1);
      return `translate(${dx}px, ${dy}px) rotate(${t * 145}deg) scale(${size})`;
    };
    const flight = star.animate(
      [0, 0.15, 0.5, 1].map((t) => ({
        offset: t,
        transform: travel(t),
        opacity: t === 0 || t === 1 ? 0 : 1,
      })),
      {
        duration: 780 + 620 * Math.random(),
        delay: Math.random() * 160,
        fill: "backwards",
      },
    );
    flight.onfinish = () => star.remove();
  }
}

export function attachSparkles(trigger: HTMLButtonElement, scene: HTMLElement) {
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const ring = trigger.querySelector("circle:last-of-type")!;
  let charge: Animation | undefined;
  let pointer: number | undefined;

  function reset() {
    charge?.cancel();
    charge = undefined;
    pointer = undefined;
    scene.removeAttribute("data-charging");
  }

  function start(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0 || charge) return;
    pointer = event.pointerId;
    (event.currentTarget as HTMLElement).setPointerCapture(pointer);
    scene.setAttribute("data-charging", "");
    charge = ring.animate(
      { strokeDashoffset: [1, 0] },
      { duration: 760, fill: "forwards" },
    );
    charge.onfinish = () => {
      scene.removeAttribute("data-charging");
      scatter(scene, true);
    };
  }

  function release(event: PointerEvent) {
    if (event.pointerId !== pointer) return;
    if (charge?.playState === "running") scatter(scene, false);
    reset();
  }

  trigger.hidden = false;
  scene.setAttribute("data-ready", "");
  for (const target of [trigger, scene]) {
    target.addEventListener("pointerdown", start, options);
    target.addEventListener("pointerup", release, options);
    target.addEventListener("pointercancel", reset, options);
    target.addEventListener("lostpointercapture", reset, options);
  }
  // Keyboard and assistive-technology clicks need no timed hold.
  trigger.addEventListener(
    "click",
    (event) => {
      if (event.detail === 0) scatter(scene, true);
    },
    options,
  );
  window.addEventListener("blur", reset, options);

  return () => {
    reset();
    listeners.abort();
    trigger.hidden = true;
    scene.removeAttribute("data-ready");
    scene.querySelectorAll("i").forEach((star) => star.remove());
  };
}
