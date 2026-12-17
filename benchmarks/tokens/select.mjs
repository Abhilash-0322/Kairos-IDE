// Launch selection moved into @kairos/context (packages/context/src/selection/)
// under outline 1.5b (KAI-051, M6 section 6). This module re-exports it so the
// token harness's imports stay stable; the package version is the reference.
export { charLimit, disclosure, heading, selectLaunchContext } from "@kairos/context";
