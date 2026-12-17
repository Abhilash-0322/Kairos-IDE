// pty-conformance functional suite (conformance/pty/GATES.md G1). The files run one
// after another in this process: PTY floods and timing-bound waits must not overlap.
// Select the candidate with KAIROS_PTY_HOST=node|rust|fake:<fault> (rule R1).
import "./pty/coverage.suite.mjs";
import "./pty/audit.suite.mjs";
import "./pty/handshake.suite.mjs";
import "./pty/frames.suite.mjs";
import "./pty/spawn.suite.mjs";
import "./pty/input.suite.mjs";
import "./pty/resize.suite.mjs";
import "./pty/exit.suite.mjs";
import "./pty/stream.suite.mjs";
import "./pty/session.suite.mjs";
import "./pty/drain.suite.mjs";
import "./pty/model.suite.mjs";
import "./pty/reattach.suite.mjs";
import "./pty/host.suite.mjs";
