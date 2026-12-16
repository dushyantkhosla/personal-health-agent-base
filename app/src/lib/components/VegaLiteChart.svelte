<script lang="ts">
  import { LoaderCircle, TriangleAlert } from '@lucide/svelte';
  import {
    chartTitle,
    validateVegaLiteSchema,
    validateVegaLiteShape,
    type ChartValidation
  } from '$lib/charts';
  import { cn } from '$lib/utils';

  let {
    spec,
    class: className = '',
    source,
    dark = false
  }: { spec: unknown; class?: string; source?: string; dark?: boolean } = $props();

  const DARK_CHART_CONFIG = {
    background: 'transparent',
    title: { color: '#f8fafc' },
    axis: {
      labelColor: '#cbd5e1',
      titleColor: '#e2e8f0',
      gridColor: '#334155',
      domainColor: '#64748b',
      tickColor: '#64748b'
    },
    legend: { labelColor: '#cbd5e1', titleColor: '#e2e8f0' },
    view: { stroke: 'transparent' }
  };

  let container: HTMLDivElement | undefined = $state();
  let loading = $state(true);
  let renderError = $state('');
  let schemaValidation = $state<ChartValidation | null>(null);

  const shape = $derived(validateVegaLiteShape(spec));
  const title = $derived(chartTitle(spec));
  const rejection = $derived.by(() => {
    if (!shape.valid) return shape.error;
    if (schemaValidation && !schemaValidation.valid) return schemaValidation.error;
    return '';
  });

  // Validate against the full Vega-Lite schema lazily, only when a chart is actually rendered.
  $effect(() => {
    const current = shape;
    let cancelled = false;
    schemaValidation = null;
    if (!current.valid) return;
    void validateVegaLiteSchema(current.spec).then((result) => {
      if (!cancelled) schemaValidation = result;
    });
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    const current = schemaValidation;
    const node = container;
    const isDark = dark;
    if (!current || !current.valid) {
      loading = !current;
      renderError = '';
      if (node) node.innerHTML = '';
      return;
    }
    if (!node) return;

    let cancelled = false;
    let finalize: (() => void) | undefined;
    loading = true;
    renderError = '';
    node.innerHTML = '';

    void (async () => {
      try {
        const { default: embed } = await import('vega-embed');
        if (cancelled) return;
        const result = await embed(node, current.spec as never, {
          actions: false,
          renderer: 'svg',
          ast: true,
          tooltip: true,
          ...(isDark ? { config: DARK_CHART_CONFIG } : {})
        });
        if (cancelled) {
          result.finalize?.();
          return;
        }
        finalize = () => result.finalize?.();
        loading = false;
      } catch (error) {
        if (cancelled) return;
        renderError = error instanceof Error ? error.message : String(error);
        loading = false;
      }
    })();

    return () => {
      cancelled = true;
      finalize?.();
    };
  });
</script>

<div class="rounded-xl border bg-card p-3 shadow-sm">
  <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
    <div class="min-w-0">
      <div class="truncate text-xs font-semibold">{title}</div>
      {#if source}
        <div class="truncate text-[10px] text-muted-foreground">{source}</div>
      {/if}
    </div>
    <span class="rounded-full border px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
      Vega-Lite v6
    </span>
  </div>

  {#if rejection}
    <div class="flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
      <TriangleAlert class="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span class="min-w-0 break-words">Chart spec rejected: {rejection}</span>
    </div>
  {:else}
    {#if loading}
      <div class="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
        <LoaderCircle class="h-3.5 w-3.5 animate-spin" /> Rendering chart…
      </div>
    {/if}
    {#if renderError}
      <div class="flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
        <TriangleAlert class="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span class="min-w-0 break-words">Chart render failed: {renderError}</span>
      </div>
    {/if}
    <div bind:this={container} class={cn('w-full min-w-0 overflow-x-auto', loading && 'hidden', className)}></div>
  {/if}
</div>
