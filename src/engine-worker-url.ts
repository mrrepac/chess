/** Bundled into the plugin by esbuild. The bot and coach spawn independent
 * workers from this one script; the controller releases its URL on unload. */
declare const ENGINE_WORKER_SOURCE: string;

let workerUrl: string | null = null;

export function ensureWorkerUrl(): string {
  if (!workerUrl) {
    const blob = new Blob([ENGINE_WORKER_SOURCE], { type: "text/javascript" });
    workerUrl = URL.createObjectURL(blob);
  }
  return workerUrl;
}

export function releaseWorkerUrl(): void {
  if (!workerUrl) return;
  URL.revokeObjectURL(workerUrl);
  workerUrl = null;
}
