<script lang="ts">
  import { Brain, ChevronDown, FileText, GitFork, LoaderCircle, Plus } from '@lucide/svelte';
  import { Badge } from '$lib/components/ui/badge';
  import { Button } from '$lib/components/ui/button';
  import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger
  } from '$lib/components/ui/dropdown-menu';
  import { ScrollArea } from '$lib/components/ui/scroll-area';
  import { Separator } from '$lib/components/ui/separator';
  import { cn, formatTime } from '$lib/utils';
  import type { ConversationSummary } from '$lib/types';

  let {
    conversations,
    selectedId,
    memoryCount,
    compactions,
    compactionFailure,
    onNewConversation,
    onSelectConversation,
    onForkConversation,
    onOpenMemory,
    onOpenArtifacts
  }: {
    conversations: ConversationSummary[];
    selectedId: number | null;
    memoryCount: number;
    compactions: Array<{ trigger: string; attempt: number; blocking?: boolean }>;
    compactionFailure: { trigger: string; error: string } | null;
    onNewConversation: () => void;
    onSelectConversation: (id: number) => void;
    onForkConversation: (id: number) => void;
    onOpenMemory: () => void;
    onOpenArtifacts: () => void;
  } = $props();
</script>

<div class="flex h-full min-h-0 flex-col">
  <div class="flex items-center gap-2 p-3">
    <Button variant="outline" class="flex-1 justify-start" onclick={onNewConversation}>
      <Plus class="h-4 w-4" /> New conversation
    </Button>
  </div>
  <Separator />
  <ScrollArea class="min-h-0 flex-1 p-2">
    {#if conversations.length === 0}
      <p class="px-2 py-6 text-center text-xs text-muted-foreground">No conversations yet.</p>
    {/if}
    <div class="space-y-1">
      {#each conversations as conversation (conversation.id)}
        <div
          class={cn(
            'group flex items-start gap-1 rounded-lg px-2 py-2 transition-colors hover:bg-accent',
            conversation.id === selectedId && 'bg-accent'
          )}
        >
          <button
            type="button"
            class="min-w-0 flex-1 text-left"
            onclick={() => onSelectConversation(conversation.id)}
          >
            <div class="line-clamp-2 text-sm font-medium leading-snug">{conversation.title}</div>
            <div class="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
              {#if conversation.parentId}
                <GitFork class="h-3 w-3" /> Fork ·
              {/if}
              <span>{formatTime(conversation.updatedAt) || 'New'}</span>
            </div>
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger
              class="rounded-md p-1 text-muted-foreground opacity-0 transition hover:bg-background hover:text-foreground group-hover:opacity-100 data-[state=open]:opacity-100"
              ariaLabel="Conversation actions"
            >
              <ChevronDown class="h-4 w-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => onForkConversation(conversation.id)}>
                <GitFork class="h-4 w-4" /> Fork from latest
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      {/each}
    </div>
  </ScrollArea>
  <Separator />
  <div class="space-y-2 p-3">
    <button
      type="button"
      class="flex w-full items-center justify-between rounded-lg border bg-background px-2.5 py-2 text-left text-xs transition hover:bg-accent"
      onclick={onOpenMemory}
    >
      <span class="flex items-center gap-2 font-medium"><Brain class="h-3.5 w-3.5" /> Profile memory</span>
      <Badge variant="secondary">{memoryCount}</Badge>
    </button>
    {#if compactions.length > 0}
      <div class="flex items-center gap-2 rounded-lg border px-2.5 py-2 text-xs text-muted-foreground">
        <LoaderCircle class="h-3.5 w-3.5 animate-spin" />
        Compacting ({compactions[0].trigger})…
      </div>
    {/if}
    {#if compactionFailure}
      <p class="rounded-lg bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive">
        Compaction failed: {compactionFailure.error}
      </p>
    {/if}
    <button
      type="button"
      class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
      onclick={onOpenArtifacts}
    >
      <FileText class="h-3.5 w-3.5" /> Artifacts
    </button>
  </div>
</div>
