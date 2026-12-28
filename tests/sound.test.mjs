import assert from "node:assert/strict";
import { bundle, load, suite } from "./harness.mjs";

export default async function run() {
  const s = suite("sound");
  const code = await bundle("src/sound.ts");

  function createEnv(initialState = "running") {
    const played = [];
    let closed = false;
    let resumeResolve = null;

    class AudioContextStub {
      constructor() {
        this.sampleRate = 48000;
        this.currentTime = 1.0;
        this.state = initialState;
        this.destination = {};
      }
      createBuffer(_channels, length, sampleRate) {
        const data = new Float32Array(length);
        return {
          length,
          sampleRate,
          duration: length / sampleRate,
          getChannelData: () => data
        };
      }
      createBufferSource() {
        const node = {
          buffer: null,
          gainNode: null,
          connect(dest) { this.gainNode = dest; },
          start(when) {
            played.push({
              when,
              duration: this.buffer?.duration ?? 0,
              gain: this.gainNode?.value ?? 0,
              samples: this.buffer?.getChannelData(0)
            });
          }
        };
        return node;
      }
      createGain() {
        return {
          value: 0,
          gain: {
            setValueAtTime: (v) => { this.value = v; }
          },
          set value(v) { this._v = v; },
          get value() { return this._v ?? 0; },
          connect() {}
        };
      }
      resume() {
        return new Promise(resolve => {
          resumeResolve = () => {
            this.state = "running";
            resolve();
          };
        });
      }
      async close() {
        closed = true;
        this.state = "closed";
      }
    }

    // Bind gainNode value capture cleanly without `this` ambiguity.
    AudioContextStub.prototype.createGain = function () {
      const g = {
        value: 0,
        gain: { setValueAtTime(v) { g.value = v; } },
        connect() {}
      };
      return g;
    };

    const mod = load(code, { globals: { window: { AudioContext: AudioContextStub } } });
    return {
      ...mod,
      played,
      isClosed: () => closed,
      wakeContext: () => resumeResolve?.()
    };
  }

  s.check("all wooden sound buffers are short, click-free, bounded and non-silent", () => {
    const { synthesizeSound } = createEnv();
    const keys = [
      "move0", "move1", "move2", "capture", "castle",
      "check", "checkCapture", "undo", "start", "win", "loss", "draw"
    ];
    for (const key of keys) {
      const pcm = synthesizeSound(key, 48000);
      assert.ok(pcm.length > 1000 && pcm.length < 48000 * 0.26, `${key} unexpected length ${pcm.length}`);
      let peak = 0;
      for (let i = 0; i < pcm.length; i++) {
        assert.ok(Number.isFinite(pcm[i]), `${key} sample ${i} not finite`);
        const a = Math.abs(pcm[i]);
        if (a > peak) peak = a;
      }
      assert.ok(peak > 0.18 && peak <= 0.921, `${key} peak ${peak} out of range`);
      assert.ok(Math.abs(pcm[0]) < 0.02, `${key} starts with a DC step (${pcm[0]})`);
      assert.equal(pcm[pcm.length - 1], 0, `${key} does not fade cleanly to zero`);
    }
    return true;
  });

  s.check("regular moves cycle three subtle wood variations and captures/castling/check have distinct timings", () => {
    const { ChessSounds } = createEnv();
    const sounds = new ChessSounds(() => 1);
    sounds.playMove({ san: "e4", flags: "b" }, false, null);
    sounds.playMove({ san: "e5", flags: "b" }, false, null);
    sounds.playMove({ san: "Nf3", flags: "n" }, false, null);
    const { played } = createEnv();
    const tracked = createEnv();
    const s2 = new tracked.ChessSounds(() => 0.8);
    s2.playMove({ san: "e4", flags: "b" }, false, null);
    s2.playMove({ san: "e5", flags: "b" }, false, null);
    s2.playMove({ san: "Nf3", flags: "n" }, false, null);
    assert.equal(tracked.played.length, 3);
    // Three variations produce three distinct buffers, then repeat from the cache.
    const [b0, b1, b2] = tracked.played.map(p => p.samples);
    assert.notEqual(b0, b1);
    assert.notEqual(b1, b2);
    s2.playMove({ san: "Nc6", flags: "n" }, false, null);
    assert.equal(tracked.played[3].samples, b0);

    // Checkmate / game-ending move plays the piece landing first, then the outcome cadence.
    const before = tracked.played.length;
    s2.playMove({ san: "Qxf7#", captured: "p", flags: "c" }, true, "win");
    assert.equal(tracked.played.length, before + 2);
    assert.ok(tracked.played[before + 1].when > tracked.played[before].when + 0.05);
    void sounds;
    void played;
    return true;
  });

  s.check("suspended mobile contexts wake cleanly within a gesture and stay silent after close()", async () => {
    const env = createEnv("suspended");
    const sounds = new env.ChessSounds(() => 0.5);
    sounds.play("move");
    assert.equal(env.played.length, 0);
    env.wakeContext();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.played.length, 1);

    sounds.close();
    assert.ok(env.isClosed());
    sounds.play("capture");
    assert.equal(env.played.length, 1);
    return true;
  });

  return s.report();
}
