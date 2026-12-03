// Functions executed inside the page via chrome.scripting.executeScript({ func }).
// CRITICAL: Chrome serializes ONLY the function's own source text. These
// functions must be fully self-contained: every helper is defined INSIDE the
// injected function body. No imports, no outer-scope references. Only browser
// globals (document, window, location, Event, URL, CSS) may be used.
// They implement fixed, narrow behavior — never arbitrary script execution.

// Visible ordinary text of the page (document.body.innerText is visibility-aware),
// capped to maxChars characters.
export function extractPageText(maxChars) {
  var cap = typeof maxChars === 'number' && maxChars > 0 ? maxChars : 20000;
  var title = document.title || '';
  var text = '';
  if (document.body && typeof document.body.innerText === 'string') {
    text = document.body.innerText;
  } else if (document.documentElement && typeof document.documentElement.innerText === 'string') {
    text = document.documentElement.innerText;
  }
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  var truncated = text.length > cap;
  if (truncated) text = text.slice(0, cap);
  return { title: title, url: location.href, text: text, truncated: truncated, length: text.length };
}

// Click only ordinary interactive elements: <button>, <a> with a safe href,
// input[type=button], or role=button / role=link. Never javascript: hrefs.
// On success renders a short-lived, non-interactive cursor indicator plus the
// managing group name at the exact click target. groupName is only ever
// rendered through textContent — never innerHTML.
export function safeClick(selector, groupName) {
  function findElement(sel) {
    if (!sel) return null;
    try {
      return document.querySelector(sel);
    } catch (e) {
      throw new Error('invalid selector: ' + (e && e.message ? e.message : String(e)));
    }
  }
  function isVisible(el) {
    if (!el) return false;
    var rects = el.getClientRects ? el.getClientRects() : [];
    if (!rects || rects.length === 0) return false;
    var style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style && (style.visibility === 'hidden' || style.display === 'none')) return false;
    return true;
  }
  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled) return true;
    var aria = el.getAttribute ? el.getAttribute('aria-disabled') : null;
    if (aria === 'true') return true;
    if (el.closest && el.closest('[disabled], fieldset[disabled]')) return true;
    return false;
  }
  function showIndicator(x, y, label) {
    // Best-effort visual feedback. Non-interactive (pointer-events:none),
    // short-lived, honors prefers-reduced-motion (static, shorter lifetime,
    // no animation). All label text is assigned via textContent only.
    try {
      if (!document.documentElement) return;
      var overlay = document.createElement('div');
      // Host marker for acceptance tests and user observability: set BEFORE
      // the overlay is appended to the document.
      overlay.setAttribute('data-ago-cursor', String(label || ''));
      overlay.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483647;';
      var dot = document.createElement('div');
      dot.style.cssText =
        'position:fixed;left:' + x + 'px;top:' + y + 'px;width:14px;height:14px;' +
        'margin:-7px 0 0 -7px;border-radius:50%;background:rgba(37,99,235,0.9);' +
        'box-shadow:0 0 0 3px rgba(37,99,235,0.35);pointer-events:none;z-index:2147483647;';
      overlay.appendChild(dot);
      if (label) {
        var tag = document.createElement('div');
        tag.textContent = String(label); // safe: textContent, never HTML
        tag.style.cssText =
          'position:fixed;left:' + (x + 12) + 'px;top:' + (y - 10) + 'px;padding:2px 8px;' +
          'border-radius:6px;background:rgba(17,24,39,0.92);color:#ffffff;' +
          'font:12px/16px system-ui,sans-serif;pointer-events:none;z-index:2147483647;' +
          'white-space:nowrap;max-width:240px;overflow:hidden;text-overflow:ellipsis;';
        overlay.appendChild(tag);
      }
      document.documentElement.appendChild(overlay);
      var reduced = false;
      try {
        reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      } catch (e) { /* assume no reduction info */ }
      var ttl = 900;
      if (!reduced) {
        ttl = 1600;
        if (dot.animate) {
          try {
            dot.animate(
              [{ transform: 'scale(1)', opacity: 1 }, { transform: 'scale(2.4)', opacity: 0 }],
              { duration: 900, easing: 'ease-out' }
            );
          } catch (e) { /* animation is decorative */ }
        }
        overlay.style.transition = 'opacity 0.35s ease';
        setTimeout(function () { overlay.style.opacity = '0'; }, ttl - 400);
      }
      setTimeout(function () {
        try {
          if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        } catch (e) { /* already gone */ }
      }, ttl);
    } catch (e) { /* indicator is strictly best-effort */ }
  }

  var el = findElement(selector);
  if (!el) throw new Error('no element matches selector');
  var tag = (el.tagName || '').toLowerCase();
  var role = (el.getAttribute && el.getAttribute('role')) || '';
  var kind = null;
  if (tag === 'button') kind = 'button';
  else if (tag === 'a') kind = 'link';
  else if (tag === 'input') {
    var inputType = (el.getAttribute('type') || 'text').toLowerCase();
    if (inputType === 'button') kind = 'button';
    else throw new Error('input type "' + inputType + '" is not click-safe');
  } else if (role === 'button') kind = 'button';
  else if (role === 'link') kind = 'link';
  else throw new Error('element is not an ordinary button or link (tag=' + tag + ')');

  if (kind === 'link') {
    var href = (el.getAttribute && el.getAttribute('href')) || '';
    if (href) {
      var proto = '';
      try {
        proto = new URL(href, location.href).protocol;
      } catch (e) {
        throw new Error('unparseable link href');
      }
      if (proto !== 'https:' && proto !== 'http:') {
        throw new Error('refusing non-http(s) link target');
      }
    }
  }
  if (!isVisible(el)) throw new Error('element is not visible');
  if (isDisabled(el)) throw new Error('element is disabled');

  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  var cx = 0;
  var cy = 0;
  try {
    var rect = el.getBoundingClientRect();
    cx = Math.round(rect.left + rect.width / 2);
    cy = Math.round(rect.top + rect.height / 2);
  } catch (e) { /* fall back to 0,0 */ }

  el.click();
  showIndicator(cx, cy, typeof groupName === 'string' ? groupName : '');
  return { clicked: true, kind: kind, selector: selector, x: cx, y: cy };
}

// Fill only ordinary text-entry fields: text-like <input> types, <textarea>,
// or contenteditable regions. Never password/hidden/file/checkbox/etc., and
// never fields whose metadata hints at sensitive data (passwords, cards, CVV,
// OTP, SSN, PIN). Visibility is validated BEFORE any mutation.
export function safeFill(selector, text) {
  function findElement(sel) {
    if (!sel) return null;
    try {
      return document.querySelector(sel);
    } catch (e) {
      throw new Error('invalid selector: ' + (e && e.message ? e.message : String(e)));
    }
  }
  function isVisible(el) {
    if (!el) return false;
    var rects = el.getClientRects ? el.getClientRects() : [];
    if (!rects || rects.length === 0) return false;
    var style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style && (style.visibility === 'hidden' || style.display === 'none')) return false;
    return true;
  }

  if (typeof text !== 'string') throw new Error('text must be a string');
  var el = findElement(selector);
  if (!el) throw new Error('no element matches selector');
  var tag = (el.tagName || '').toLowerCase();

  var sensitive = /passw|passwd|pwd|secret|token|cvv|cvc|\bcc-|card.?num|creditcard|credit.?card|cc.?num|\bcc\b|\bssn\b|otp|one.?time|2fa|\bpin\b|security.?code/i;
  var hints = [
    el.getAttribute && el.getAttribute('name'),
    el.getAttribute && el.getAttribute('id'),
    el.getAttribute && el.getAttribute('autocomplete'),
    el.getAttribute && el.getAttribute('aria-label'),
    el.getAttribute && el.getAttribute('placeholder')
  ];
  for (var i = 0; i < hints.length; i++) {
    if (hints[i] && sensitive.test(hints[i])) throw new Error('field looks sensitive; refusing to fill');
  }
  if (el.id && document.querySelector && typeof CSS !== 'undefined' && CSS.escape) {
    var label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
    if (label && sensitive.test(label.textContent || '')) {
      throw new Error('field label looks sensitive; refusing to fill');
    }
  }

  var fillable = false;
  var inputType = '';
  if (tag === 'textarea') {
    fillable = true;
  } else if (tag === 'input') {
    inputType = (el.getAttribute('type') || 'text').toLowerCase();
    if (['text', 'search', 'url', 'email', 'tel', 'number'].indexOf(inputType) >= 0) fillable = true;
    else throw new Error('input type "' + inputType + '" is not fill-safe');
  } else if (el.isContentEditable) {
    fillable = true;
  } else {
    throw new Error('element is not an ordinary text field (tag=' + tag + ')');
  }
  if (!fillable) throw new Error('element is not fillable');
  if (el.disabled || el.readOnly) throw new Error('field is disabled or read-only');
  // Visibility is verified BEFORE mutating the field.
  if (!isVisible(el)) throw new Error('element is not visible');

  el.focus();
  if (tag === 'input' || tag === 'textarea') el.value = text;
  else el.textContent = text;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { filled: true, selector: selector, length: text.length };
}
