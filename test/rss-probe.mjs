#!/usr/bin/env node
// rss-probe.mjs — measure retained heap delta after opening a session index.
// Run in a child with --expose-gc so the measurement is deterministic:
// baseline after gc, open, gc again, report the retained delta (the design
// trigger is "retained parsed session + render caches exceed ~2× file size
// after GC").
import { createSessionIndex } from "../session-index.mjs";

const file = process.argv[2];
const gc = () => {
  if (global.gc) {
    global.gc();
    global.gc();
  }
};
gc();
const base = process.memoryUsage().heapUsed;
const index = createSessionIndex(file);
const t0 = process.cpuUsage();
await index.open();
const cpu = process.cpuUsage(t0);
gc();
const after = process.memoryUsage().heapUsed;
console.log(JSON.stringify({ base, after, delta: after - base, bytes: index.bytesRead, cpuMs: (cpu.user + cpu.system) / 1000 }));
index.dispose();
