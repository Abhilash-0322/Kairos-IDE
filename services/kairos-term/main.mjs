#!/usr/bin/env node
import { runTerminalModelProcess } from "./model-process.mjs";

process.exitCode = await runTerminalModelProcess();
