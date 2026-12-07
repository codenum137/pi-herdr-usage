import { readUsage, usageLines } from './codex-cache.js';

// The standalone Herdr dashboard uses the same reader and formatter as Pi.
export { readUsage, usageLines };

// Only while a local card is visible. Keep the two-argument API across /reload.
export function watchUsage(show, read = readUsage) {
  let previous;
  function update() {
    const text = usageLines(read()).join('\n');
    if (text !== previous) { previous = text; show(text); }
  }
  update();
  const timer = setInterval(update, 1000);
  return () => clearInterval(timer);
}
