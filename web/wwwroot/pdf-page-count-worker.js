importScripts('/vendor/pdf-lib/pdf-lib-1.17.1.min.js');

self.onmessage = async ({ data: file }) => {
  try {
    const pdf = await PDFLib.PDFDocument.load(await file.arrayBuffer(), { updateMetadata: false });
    const count = pdf.getPageCount();
    self.postMessage(count > 0 ? count : null);
  } catch {
    self.postMessage(null);
  }
};
