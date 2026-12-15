<script lang="ts">
  import { LoaderCircle, TriangleAlert } from '@lucide/svelte';
  import { validateVegaLiteSpec } from '$lib/charts';
  import { cn } from '$lib/utils';

  let {
    spec,
    class: className = '',
    source
  }: { spec: unknown; class?: string; source?: string } = $props();

  let container: HTMLDivElement | undefined = $state();
  let loading = $state(true);
  let renderError = $state('');

  const validation = $derived(validateVegaLiteSpec(spec));
  const title = $derived.by(() => {
    if (!spec || typeof spec !== 'object') return 'Chart';
    const raw = (spec as { title?: unknown }).title;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (raw && typeof raw === 'object' && 'text' in raw) {
      const text = (raw as { text?: unknown }).text;
      if (typeof text === 'string' && text.trim()) return text.trim();
    }
    return 'Chart';
  });

  $effect(() => {
    const current = validation;
    const node = container;
    if (!current.valid) {
      loading = false;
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
          tooltip: true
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

  {#if !validation.valid}
    <div class="flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
      <TriangleAlert class="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span class="min-w-0 break-words">Chart spec rejected: {validation.error}</span>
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
