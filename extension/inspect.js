// Chrome serializes this function and runs it in the granted page's isolated world.
export function inspectPage(action, selector) {
  if (action === 'performance') {
    const [nav] = performance.getEntriesByType('navigation');
    return {
      readyState: document.readyState,
      navigation: nav ? {
        type: nav.type,
        responseStartMs: nav.responseStart,
        domContentLoadedMs: nav.domContentLoadedEventEnd,
        loadMs: nav.loadEventEnd,
      } : null,
      paint: performance.getEntriesByType('paint').map(({ name, startTime }) => ({ name, startTime })),
    };
  }
  if (action === 'resources') {
    const entries = performance.getEntriesByType('resource');
    return {
      total: entries.length,
      entries: entries.slice(-100).map(entry => {
        const url = new URL(entry.name, document.baseURI);
        return {
          origin: /^https?:$/.test(url.protocol) ? url.origin : url.protocol,
          type: entry.initiatorType,
          durationMs: entry.duration,
          transferBytes: entry.transferSize,
        };
      }),
    };
  }
  if (action !== 'element') throw Error('Unknown inspection');
  const element = document.querySelector(selector);
  if (!element) throw Error('No element matches the selector');
  const box = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  return {
    tag: element.localName, role: element.getAttribute('role'),
    box: { x: box.x, y: box.y, width: box.width, height: box.height },
    display: style.display, visibility: style.visibility,
    fontFamily: style.fontFamily, fontSize: style.fontSize,
    color: style.color, backgroundColor: style.backgroundColor,
  };
}
