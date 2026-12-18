<script lang="ts">
  import { Sparkles } from '@lucide/svelte';
  import { Badge } from '$lib/components/ui/badge';
  import { Button } from '$lib/components/ui/button';
  import { Dialog } from '$lib/components/ui/dialog';
  import { Separator } from '$lib/components/ui/separator';
  import type { MemoryItem } from '$lib/types';

  let {
    open = $bindable(false),
    memory,
    compactions,
    compactionFailure,
    selectedId,
    busy,
    onCompact
  }: {
    open?: boolean;
    memory: MemoryItem[];
    compactions: Array<{ trigger: string; attempt: number; blocking?: boolean }>;
    compactionFailure: { trigger: string; error: string } | null;
    selectedId: number | null;
    busy: boolean;
    onCompact: () => void;
  } = $props();
</script>

<Dialog bind:open={open} title="Profile memory & context" description="Durable profile facts the agent maintains automatically, plus compaction status.">
  <div class="space-y-4">
    <div>
      <div class="mb-2 flex items-center justify-between">
        <h3 class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">User profile</h3>
        <Badge variant="secondary">{memory.length}/50</Badge>
      </div>
      {#if memory.length === 0}
        <p class="rounded-lg border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
          No profile facts yet. As you share durable preferences, goals, or context, the agent updates
          this automatically — no need to ask it to remember.
        </p>
      {:else}
        <ul class="scroll-thin max-h-64 space-y-1.5 overflow-auto pr-1">
          {#each memory as item (item.id)}
            <li class="rounded-lg border bg-muted/20 px-3 py-2 text-sm">
              <div class="flex items-start gap-2">
                <Badge variant="outline" class="mt-0.5 shrink-0 font-mono text-[10px]">{item.id}</Badge>
                <span class="min-w-0 flex-1 break-words">{item.text}</span>
              </div>
            </li>
          {/each}
        </ul>
        <p class="mt-2 text-[11px] text-muted-foreground">
          Updated automatically each turn as new preferences, goals, or context come up.
        </p>
      {/if}
    </div>
    <Separator />
    <div class="space-y-2">
      <h3 class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Compaction</h3>
      {#if compactions.length > 0}
        <p class="text-xs text-muted-foreground">
          Compacting now ({compactions.map((c) => c.trigger).join(', ')}).
        </p>
      {:else if compactionFailure}
        <p class="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {compactionFailure.error}
        </p>
      {:else}
        <p class="text-xs text-muted-foreground">
          Automatic compaction keeps the live context small. The raw append-only transcript is never deleted and stays searchable with
          <code class="rounded bg-muted px-1">search_history</code>.
        </p>
      {/if}
      <Button variant="outline" size="sm" onclick={onCompact} disabled={!selectedId || busy}>
        <Sparkles class="h-3.5 w-3.5" /> Compact now
      </Button>
    </div>
  </div>
</Dialog>
