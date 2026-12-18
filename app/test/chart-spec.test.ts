import test from 'node:test';
import assert from 'node:assert/strict';
import { createJiti } from 'jiti';

type ShapeResult = { valid: true; spec: unknown } | { valid: false; error: string };
type Validator = (spec: unknown) => ShapeResult;
type CorpusCase = { name: string; expected: 'accept' | 'reject'; spec: unknown };

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { validateVegaLiteShape: sharedValidate } = await jiti.import<{ validateVegaLiteShape: Validator }>(
  '../src/lib/chart-spec.ts'
);
const { validateVegaLiteShape: browserValidate } = await jiti.import<{ validateVegaLiteShape: Validator }>(
  '../src/lib/charts.ts'
);
const { chartSpecCorpus } = await jiti.import<{ chartSpecCorpus: CorpusCase[] }>(
  './chart-spec-corpus.ts'
);

for (const specimen of chartSpecCorpus) {
  test(`browser chart validator ${specimen.expected}s ${specimen.name}`, () => {
    const expected = specimen.expected === 'accept';
    const shared = sharedValidate(specimen.spec);
    const browser = browserValidate(specimen.spec);
    assert.equal(shared.valid, expected, specimen.name);
    assert.equal(browser.valid, expected, specimen.name);
    assert.equal(browser.valid, shared.valid, specimen.name);
    if (!browser.valid && !shared.valid) {
      assert.equal(browser.error, shared.error, specimen.name);
    }
  });
}
