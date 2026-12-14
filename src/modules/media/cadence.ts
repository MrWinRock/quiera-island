/** Gate display callbacks against a stable timeline. Reset after stalls instead of catching up. */
export function frameCadence(fps: number) {
  const interval = 1000 / fps;
  let next = -Infinity;
  return (now: number) => {
    // WebView timestamps can round a frame a fraction of a millisecond early.
    if (now + 0.5 < next) return false;
    next = (now - next >= interval ? now : next) + interval;
    return true;
  };
}
