# Constrained research sources

The specialist sub-agents (`invoke_health_expert`, `invoke_health_coach`) have two read-only research
tools from `workspace/extensions/health-research.ts`:

1. `search_health_sources({ query, source?, limit? })` — searches allowlisted knowledge bases using
   general topic keywords only.
2. `fetch_health_source({ url, max_chars? })` — extracts readable text from one allowlisted HTTPS
   URL. Non-allowlisted domains, non-HTTPS URLs, credentials, non-443 ports, and redirects to
   disallowed hosts are rejected.

## Default allowlist

| Source | Allowed domain(s) | Use for |
| --- | --- | --- |
| NHS | `nhs.uk` (all subdomains) | UK clinical/self-care guidance, red flags, condition pages |
| CDC | `cdc.gov` (all subdomains) | US public-health guidance, prevention, safety |
| Wikipedia | `wikipedia.org` (all subdomains) | Background definitions only; not medical advice |

Override with an environment variable (comma-separated host suffixes):

```bash
HEALTH_RESEARCH_DOMAINS="nhs.uk,cdc.gov,wikipedia.org"
```

## Example starting points

- NHS: `https://www.nhs.uk/conditions/`, `https://www.nhs.uk/live-well/sleep-and-tiredness/`
- CDC: `https://www.cdc.gov/sleep/`, `https://www.cdc.gov/`
- Wikipedia: `https://en.wikipedia.org/wiki/Sleep`

Use `search_health_sources` first; then `fetch_health_source` on selected results. Always cite the
returned title, URL, and retrieval date. If a provider/search returns no results or is blocked in the
environment, report that honestly and do not fabricate a citation.

## Privacy rule

Never send personal or synthetic health data (wearable values, lab values, dates of birth, names,
medication lists, conversation content) in a research query. Use generic topic keywords such as
`adult sleep hygiene` or `insomnia red flags`. Local files under `/workspace/health-data/` stay local.
