import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { candidateFocusSchema, viewportSchema, type ArbiterInput } from "@peek/contracts";
import { createArbiter, defaultArbiterTemperature, jevModel } from "@peek/arbiter-jev";

test("F11 repeated Jev states report the same calibrated choice that can be replayed", async context => {
  const directory = await mkdtemp(join(tmpdir(), "peek-repeated-state-"));
  try {
    let probability = 0.95;
    const http = context.mock.method(globalThis, "fetch", async () => {
      const choice = probability;
      probability = 0.75;
      return Response.json({
        model: jevModel,
        answers: {
          focus: { type: "choice", choice: "c0", probabilities: { c0: choice, none: 1 - choice } },
          hijack: { type: "noul", noul: 0 },
        },
      });
    });
    const input: ArbiterInput = {
      mode: "live", transition: "initial", viewport: viewportSchema.parse({ width: 412, height: 839 }),
      candidates: [candidateFocusSchema.parse({
        frameId: 2, selector: "#headline", label: "Top story", role: "heading",
        rect: { x: 0, y: 0, width: 412, height: 100 }, point: { x: 206, y: 50 },
        saliency: 0.9, motion: 0, interactive: false, pendingHydration: false,
      })],
    };
    const arbiter = createArbiter({ directory, apiKey: "fixture-no-secret", record: true, temperature: defaultArbiterTemperature });
    const signal = new AbortController().signal;
    const live = await Promise.all([arbiter.choose(input, signal), arbiter.choose(input, signal)]);
    assert.equal(http.mock.callCount(), 1, "Duplicate live states within an audit must share one provider call.");
    const replay = await arbiter.choose({ ...input, mode: "replay" }, signal);
    assert.ok(replay.ok);
    assert.equal(replay.value.source, "replay");
    for (const result of live) {
      assert.ok(result.ok);
      assert.equal(result.value.source, "live");
      assert.deepEqual(result.value.choice, replay.value.choice);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
