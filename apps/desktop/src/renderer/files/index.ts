// KAI-091 Lane 5 (M17): file tree and editor panels. Lane 4's workbench
// imports only these names and props. The panels' stylesheet is
// files/files.css, imported once by main.tsx (node tests import these
// modules without it).
export { FileTreePanel, type FileTreePanelProps } from "./FileTreePanel.js";
export { DocsPanel, isDocsEntry, type DocsPanelProps } from "./DocsPanel.js"; // KAI-241
export { EditorPanel, type EditorPanelProps, type CloseGuard } from "./EditorPanel.js";
