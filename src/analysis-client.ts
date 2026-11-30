import type { AnalysisRequest, AnalysisResponse, PositionAnalysis } from "./engine-analysis";
import { ensureWorkerUrl } from "./engine-worker-url";

type PositionInput = Pick<AnalysisRequest, "fen" | "startFen" | "sanHistory" | "playedSan">;

function aborted(): DOMException {
  return new DOMException("Analysis cancelled", "AbortError");
}

/** One consumer can reuse its worker across a whole game review. Replacing
 * an unfinished request interrupts the actual search as well as its promise. */
export class AnalysisClient {
  private worker: Worker | null = null;
  private pending: {
    id: number;
    resolve: (value: PositionAnalysis) => void;
    reject: (error: Error) => void;
  } | null = null;
  private nextId = 0;
  private disposed = false;

  async analyze(position: PositionInput): Promise<PositionAnalysis> {
    if (this.disposed) throw aborted();
    if (this.pending) this.cancel();
    if (!this.worker) {
      const worker = new Worker(ensureWorkerUrl());
      this.worker = worker;
      worker.onmessage = ({ data }: MessageEvent<AnalysisResponse>) => {
        const request = this.pending;
        if (this.worker !== worker || !request || data.id !== request.id) return;
        this.pending = null;
        if (data.ok) request.resolve(data.analysis);
        else request.reject(new Error(data.error));
      };
      worker.onerror = (event) => {
        if (this.worker === worker) this.stop(new Error(event.message || "Analysis worker failed"));
      };
      worker.onmessageerror = () => {
        if (this.worker === worker) this.stop(new Error("Invalid analysis worker message"));
      };
    }

    const id = ++this.nextId;
    const worker = this.worker;
    return new Promise<PositionAnalysis>((resolve, reject) => {
      this.pending = { id, resolve, reject };
      const request: AnalysisRequest = { ...position, type: "analyze", id };
      try {
        worker.postMessage(request);
      } catch (error) {
        this.stop(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private stop(error: Error): void {
    const pending = this.pending;
    const worker = this.worker;
    this.pending = null;
    this.worker = null;
    worker?.terminate();
    pending?.reject(error);
  }

  cancel(): void {
    this.stop(aborted());
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }
}
