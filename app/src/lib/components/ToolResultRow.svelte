<script lang="ts">
  import {
    isToolResultError,
    toolResultDetailsText,
    toolResultPreview,
    toolResultText
  } from '$lib/messages';
  import type { Message } from '$lib/types';
  import { cn } from '$lib/utils';

  let { message }: { message: Message } = $props();

  const toolName = $derived(message.toolName?.trim() || 'Tool result');
  const isError = $derived(isToolResultError(message));
  const output = $derived(toolResultText(message));
  const details = $derived(toolResultDetailsText(message));
  const preview = $derived(toolResultPreview(message));
</script>

<details
  class={cn(
    'ml-9 max-w-[88%] rounded-lg border bg-muted/20 text-xs',
    isError && 'border-destructive/40 bg-destructive/5'
  )}
  open={isError}
>
  <summary class="flex cursor-pointer list-inside items-center gap-2 px-3 py-2">
    <span class="font-medium text-foreground">{toolName}</span>
    <span class={isError ? 'font-medium text-destructive' : 'text-muted-foreground'}>
      {isError ? 'Error' : 'Result'}
    </span>
    {#if preview}
      <span class="min-w-0 truncate text-muted-foreground">{preview}</span>
    {/if}
  </summary>
  <div class="space-y-2 border-t px-3 py-2">
    {#if message.errorMessage}
      <p class="break-words text-destructive">{message.errorMessage}</p>
    {/if}
    {#if output}
      <pre class="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[11px] text-foreground">{output}</pre>
    {:else if !details}
      <p class="italic text-muted-foreground">(no output)</p>
    {/if}
    {#if details}
      <pre class="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[11px] text-muted-foreground">{details}</pre>
    {/if}
  </div>
</details>
