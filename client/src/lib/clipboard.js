/**
 * Copy plain text to the clipboard: exactly `text`, nothing added, no formatting.
 * Uses the async Clipboard API, with the classic hidden-textarea fallback for browsers or
 * contexts without it. Resolves true when copied, false when the browser refused.
 */
export async function copyText(text, env = globalThis) {
  const value = String(text ?? '');
  try {
    if (env.navigator?.clipboard?.writeText) {
      await env.navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // fall through to the fallback (e.g. permission denied)
  }
  const doc = env.document;
  if (!doc?.createElement || !doc.body) return false;
  const area = doc.createElement('textarea');
  area.value = value;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  doc.body.appendChild(area);
  try {
    area.select();
    return Boolean(doc.execCommand?.('copy'));
  } catch {
    return false;
  } finally {
    doc.body.removeChild(area);
  }
}
