export type ChartSpecCorpusCase = {
  name: string;
  expected: 'accept' | 'reject';
  spec: unknown;
};

const validSpec = {
  $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
  data: {
    values: [
      { day: 'Mon', minutes: 420 },
      { day: 'Tue', minutes: 455 }
    ]
  },
  mark: 'bar',
  encoding: {
    x: { field: 'day', type: 'nominal' },
    y: { field: 'minutes', type: 'quantitative' }
  }
};

/**
 * Shared specimens asserted against both the browser renderer's validator and
 * the server-side `publish_chart` tool so the two sides cannot drift apart.
 */
export const chartSpecCorpus: ChartSpecCorpusCase[] = [
  { name: 'valid', expected: 'accept', spec: validSpec },
  {
    name: 'blocked-key',
    expected: 'reject',
    spec: { ...validSpec, usermeta: { embedOptions: {} } }
  },
  {
    name: 'oversized',
    expected: 'reject',
    spec: {
      ...validSpec,
      data: { values: [{ day: 'Mon', minutes: 420, note: 'x'.repeat(250_000) }] }
    }
  },
  {
    name: 'wrong schema version',
    expected: 'reject',
    spec: { ...validSpec, $schema: 'https://vega.github.io/schema/vega-lite/v5.json' }
  }
];
