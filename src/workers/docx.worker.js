// Extracts raw text from a .docx off the main thread (mammoth is synchronous-heavy on big files).
importScripts('../vendor/mammoth.min.js');
self.onmessage = async (e) => {
  try {
    const r = await mammoth.extractRawText({ arrayBuffer: e.data.buf });
    self.postMessage({ ok: true, text: r.value || '' });
  } catch (err) {
    self.postMessage({ ok: false, error: String((err && err.message) || err) });
  }
};
