// The API price list: which row a model id lands on, and what a request then costs.

import test from "node:test";
import assert from "node:assert/strict";
import { priceFor, messageApiCost } from "../src/lib/value.js";
import { costOf, cacheCostOf } from "../src/lib/claude-code.js";

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
const record = (model, over = {}) => ({ model, input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, ...over });

test("each model id gets its own row of the published price list", () => {
  const published = {
    "claude-fable-5-2": [8, 40, 0.2],
    "claude-mythos-5-2": [8, 40, 0.2],
    "claude-fable-5-1": [10, 50, 0.25],
    "claude-fable-5": [10, 50, 1],
    "claude-opus-5-6": [4, 20, 0.2],
    "claude-opus-5-5": [4, 20, 0.2],
    "claude-opus-5": [5, 25, 0.5],
    "claude-opus-4-8": [5, 25, 0.5],
    "claude-opus-4-5-20251101": [5, 25, 0.5],
    "claude-sonnet-5-6": [2, 10, 0.1],
    "claude-sonnet-5-5": [2, 10, 0.1],
    "claude-sonnet-5": [2, 10, 0.2],
    "claude-sonnet-4-6": [3, 15, 0.3],
    "claude-haiku-5-5": [0.1, 0.5, 0.01],
    "claude-haiku-4-5-20251001": [1, 5, 0.1],
  };
  for (const [model, prices] of Object.entries(published)) {
    const { input, output, cacheRead } = priceFor(model);
    assert.deepEqual([input, output, cacheRead], prices, model);
  }
});

test("a model that can't be read is priced as the current Sonnet", () => {
  assert.equal(priceFor(null), priceFor("claude-sonnet-5-6"));
  assert.equal(priceFor("unknown"), priceFor("claude-sonnet-5-6"));
});

test("Haiku 5.5 costs more once the whole prompt, cache included, passes 100,000 tokens", () => {
  const atLimit = record("claude-haiku-5-5", { input: 10_000, cacheRead: 80_000, cacheWrite5m: 10_000, output: 1_000 });
  near(costOf(atLimit), (10_000 * 0.1 + 80_000 * 0.01 + 10_000 * 0.125 + 1_000 * 0.5) / 1e6);

  const over = { ...atLimit, cacheRead: 80_001 };
  near(costOf(over), (10_000 * 0.5 + 80_001 * 0.05 + 10_000 * 0.625 + 1_000 * 2.5) / 1e6);
  near(cacheCostOf(over).paid, (80_001 * 0.05 + 10_000 * 0.625) / 1e6);
  near(cacheCostOf(over).uncached, (90_001 * 0.5) / 1e6);

  near(messageApiCost({ model: "claude-haiku-5-5", inputTokens: 200_000, outputTokens: 1_000 }), 0.1025);
});

test("other models cost the same per token however long the prompt is", () => {
  near(costOf(record("claude-opus-5-6", { input: 900_000, cacheWrite1h: 1_000 })), 3.608);
});
