// node:url for the job modules. Paths only name bundled files (see fs.mjs).
export const fileURLToPath = (url) => decodeURIComponent(new URL(String(url)).pathname);
export const pathToFileURL = (path) => new URL(`file://${path}`);
