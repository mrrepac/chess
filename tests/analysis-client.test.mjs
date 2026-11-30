import assert from "node:assert/strict";
import { bundle, load, suite } from "./harness.mjs";

export default async function run() {
  const s = suite("analysis client");
  const source = await bundle("src/analysis-client.ts", { ENGINE_WORKER_SOURCE: '""' });
  const input = { fen: "position", playedSan: "e4", sanHistory: [] };
  const result = { best: { san: ["e4"], scoreCp: 20, mateIn: null }, depth: 3 };

  function fixture() {
    const workers = [];
    class Worker {
      constructor() { workers.push(this); }
      postMessage(request) { this.request = request; }
      terminate() { this.terminated = true; }
      reply() { this.onmessage({ data: { id: this.request.id, ok: true, analysis: result } }); }
    }
    const { AnalysisClient } = load(source, {
      globals: { Worker, URL: { createObjectURL: () => "blob:analysis-test" } }
    });
    return { client: new AnalysisClient(), workers };
  }

  s.check("a full review can reuse one worker and preserve the chosen move", async () => {
    const { client, workers } = fixture();
    const first = client.analyze(input);
    assert.deepEqual(workers[0].request, { ...input, type: "analyze", id: 1 });
    workers[0].reply();
    assert.equal(await first, result);
    const second = client.analyze({ fen: "next position" });
    workers[0].onmessage({ data: { id: 1, ok: true, analysis: {} } });
    workers[0].reply();
    assert.equal(await second, result);
    client.dispose();
    return workers.length === 1 && workers[0].terminated;
  });

  s.check("superseding, cancelling and disposing suppress stale worker callbacks", async () => {
    const { client, workers } = fixture();
    const first = client.analyze(input);
    const second = client.analyze(input);
    await assert.rejects(first, { name: "AbortError" });
    assert.ok(workers[0].terminated);
    workers[0].reply();
    workers[0].onerror({ message: "stale" });
    client.cancel();
    await assert.rejects(second, { name: "AbortError" });
    assert.ok(workers[1].terminated);
    const third = client.analyze(input);
    client.dispose();
    await assert.rejects(third, { name: "AbortError" });
    await assert.rejects(client.analyze(input), { name: "AbortError" });
    return workers.length === 3 && workers[2].terminated;
  });

  s.check("an engine error is retryable and a crashed worker is replaced", async () => {
    const { client, workers } = fixture();
    const invalid = client.analyze(input);
    workers[0].onmessage({ data: { id: workers[0].request.id, ok: false, error: "illegal move" } });
    await assert.rejects(invalid, /illegal move/);
    const crashed = client.analyze(input);
    workers[0].onerror({ message: "worker crashed" });
    await assert.rejects(crashed, /worker crashed/);
    assert.ok(workers[0].terminated);
    const retry = client.analyze(input);
    workers[1].reply();
    assert.equal(await retry, result);
    client.dispose();
    return workers.length === 2;
  });
  return s.report();
}
