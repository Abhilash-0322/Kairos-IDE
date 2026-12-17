// KAI-122 lane H: the Source view every text kind shares: the head read's text, as is.
import type { FileViewProps } from "./view-registry.js";

export function SourceView(props: FileViewProps) {
  const { read } = props;
  if (read.tier === "binary" || read.text === null) {
    return <div className="viewer-doc-notice">This file is binary or not UTF-8 ({read.bytes} bytes), so it has no source view.</div>;
  }
  return (
    <>
      {read.truncated ? <div className="viewer-doc-notice">Showing the first part of a large file ({read.bytes} bytes on disk).</div> : null}
      <pre className="viewer-doc-source">{read.text}</pre>
    </>
  );
}
