<script lang="ts">
  import { Download, FileText, LoaderCircle, RefreshCw } from '@lucide/svelte';
  import { Button } from '$lib/components/ui/button';
  import { ScrollArea } from '$lib/components/ui/scroll-area';
  import { Sheet } from '$lib/components/ui/sheet';
  import { cn, formatBytes, formatTime } from '$lib/utils';
  import type { ArtifactInfo } from '$lib/types';

  let {
    open = $bindable(false),
    artifacts,
    loading,
    onRefresh
  }: {
    open?: boolean;
    artifacts: ArtifactInfo[];
    loading: boolean;
    onRefresh: () => void;
  } = $props();

  function artifactUrl(path: string, inline = false): string {
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    return `/api/artifacts/${encoded}${inline ? '?inline=1' : ''}`;
  }
</script>

<Sheet bind:open={open} side="right" title="Artifacts" class="max-w-lg">
  <div class="flex h-full min-h-0 flex-col">
    <div class="flex items-center justify-between border-b px-4 py-2">
      <p class="text-xs text-muted-foreground">Files written to <code class="rounded bg-muted px-1">/workspace/artifacts</code></p>
      <Button variant="ghost" size="sm" onclick={onRefresh} disabled={loading}>
        <RefreshCw class={cn('h-3.5 w-3.5', loading && 'animate-spin')} /> Refresh
      </Button>
    </div>
    <ScrollArea class="min-h-0 flex-1 p-3">
      {#if loading && artifacts.length === 0}
        <div class="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
          <LoaderCircle class="h-4 w-4 animate-spin" /> Loading artifacts…
        </div>
      {:else if artifacts.length === 0}
        <div class="py-10 text-center text-sm text-muted-foreground">
          <FileText class="mx-auto mb-2 h-7 w-7 opacity-50" />
          No artifacts yet. Ask the agent to generate a PDF or report.
        </div>
      {:else}
        <ul class="space-y-2">
          {#each artifacts as artifact (artifact.path)}
            <li class="flex items-center gap-3 rounded-lg border bg-card p-3">
              <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted">
                <FileText class="h-4 w-4 text-muted-foreground" />
              </div>
              <div class="min-w-0 flex-1">
                <div class="truncate text-sm font-medium">{artifact.name}</div>
                <div class="truncate text-[11px] text-muted-foreground">
                  {artifact.path} · {formatBytes(artifact.size)} · {formatTime(artifact.modifiedAt)}
                </div>
              </div>
              <a
                href={artifactUrl(artifact.path, true)}
                target="_blank"
                rel="noreferrer"
                class="rounded-md p-2 text-muted-foreground transition hover:bg-accent hover:text-foreground"
                title="Open in new tab"
                aria-label={`Open ${artifact.name}`}
              >
                <FileText class="h-4 w-4" />
              </a>
              <a
                href={artifactUrl(artifact.path)}
                download={artifact.name}
                class="rounded-md p-2 text-muted-foreground transition hover:bg-accent hover:text-foreground"
                title="Download"
                aria-label={`Download ${artifact.name}`}
              >
                <Download class="h-4 w-4" />
              </a>
            </li>
          {/each}
        </ul>
      {/if}
    </ScrollArea>
  </div>
</Sheet>
