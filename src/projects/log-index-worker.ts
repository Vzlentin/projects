/** The worker thread of a search of the log index: it runs the job of its `workerData` and posts the hits. */
import { parentPort, workerData } from "node:worker_threads";
import { type LogIndexJob, updateAndSearch } from "./log-index.ts";

// SAFETY: `searchLogIndex` starts this worker with a `LogIndexJob` as its `workerData`.
const job = workerData as LogIndexJob;

if (parentPort === null) throw new Error("The log index worker runs only in a worker thread");

parentPort.postMessage(updateAndSearch(job));
