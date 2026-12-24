/** Next runs this once when the server starts. */
export async function register(): Promise<void> {
  // Next also builds this file for the edge runtime, which has no database driver: keep the import inside the check.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startWorkerWatch } = await import("./lib/alerts/worker-watch.js");
    startWorkerWatch();
  }
}
