# Chart contract — Vega-Lite version 6

The Data Science specialist publishes charts with `publish_chart({ name, title?, spec })` from
`/workspace/extensions/health-charts.ts`.

## Spec shape

A chart spec is a **plain JSON object** with at least:

- `$schema`: `"https://vega.github.io/schema/vega-lite/v6.json"` (version 6 required)
- `data.values`: non-empty array of inline data objects (no `data.url`)
- `mark`: a non-empty string or `{ "type": "..." }`
- `encoding`: non-empty object mapping channels to fields/types (e.g. `x`, `y`, `color`)

Disallowed anywhere in the spec: `url`, `href`, `usermeta`, `loader`. Maximum spec size is 250 KB.
The server tool validates this contract, writes pretty-printed JSON to
`/workspace/artifacts/charts/<slug>.vl.json`, and returns the spec in tool `details.chart.spec`.

The PWA chat UI receives the tool `details`, parses the JSON against the official Vega-Lite v6
JSON schema with Ajv, applies the same local safety checks, and renders it with `vega-embed`
(SVG renderer, AST/interpreter mode, actions disabled). Assistant messages that include a fenced
Vega-Lite v6 JSON block are rendered the same way. Invalid specs show an explicit rejection message
instead of drawing.

## Examples

Baseline vs recent comparison:

```json
{
  "$schema": "https://vega.github.io/schema/vega-lite/v6.json",
  "title": "Sleep duration: baseline vs last week",
  "data": {
    "values": [
      { "window": "Baseline (14d)", "sleep_h": 7.69 },
      { "window": "Last week (7d)", "sleep_h": 6.30 }
    ]
  },
  "mark": { "type": "bar" },
  "encoding": {
    "x": { "field": "window", "type": "nominal", "title": "Window" },
    "y": { "field": "sleep_h", "type": "quantitative", "title": "Sleep duration (h/night)" }
  }
}
```

Daily time series line:

```json
{
  "$schema": "https://vega.github.io/schema/vega-lite/v6.json",
  "title": "Nightly sleep duration (synthetic, 21 days)",
  "data": {
    "values": [
      { "date": "2025-11-03", "sleep_h": 7.5 },
      { "date": "2025-11-04", "sleep_h": 7.8 }
    ]
  },
  "mark": { "type": "line", "point": true },
  "encoding": {
    "x": { "field": "date", "type": "temporal", "title": "Date" },
    "y": { "field": "sleep_h", "type": "quantitative", "title": "Sleep (h)" }
  }
}
```

## Rules for the specialist

- Chart only values actually computed from `/workspace/health-data` (or user-provided local data).
- Prefer simple, readable charts; aggregate noisy series if needed.
- Label units; note missing data (`steps` has one `NA`) and small sample sizes.
- Mention the chart title/path in the findings; do not paste giant specs into the final answer
  unless the user asks for the JSON itself.
