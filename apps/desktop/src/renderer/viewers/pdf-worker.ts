// KAI-122 lane H: the pdf.js worker, bundled by Vite as its own module from 'self' (the app CSP
// has script-src 'self', which worker-src falls back to). pdf.worker sets itself up on import
// when it runs in a worker. Never imported by the renderer directly: pdf-loader.ts starts it.
import "pdfjs-dist/build/pdf.worker.min.mjs";
