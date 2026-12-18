<script lang="ts">
  import { tick } from 'svelte';
  import { Bot, LoaderCircle, Sparkles, User } from '@lucide/svelte';
  import Markdown from '$lib/components/Markdown.svelte';
  import VegaLiteChart from '$lib/components/VegaLiteChart.svelte';
  import { chartFromDetails, extractVegaLiteSpecs } from '$lib/charts';
  import { messageText } from '$lib/messages';
  import type { ResolvedTheme } from '$lib/theme';
  import { Badge } from '$lib/components/ui/badge';
  import { Separator } from '$lib/components/ui/separator';
  import type { ConversationView, EntryRecord, Message } from '$lib/types';

  let {
    loading,
    view,
    liveMessage,
    busy,
    retry,
    runFailure,
    theme,
    onUseSuggestion
  }: {
    loading: boolean;
    view: ConversationView | null;
    liveMessage: Message | null;
    busy: boolean;
    retry: { error?: string; at?: number } | null;
    runFailure: { reason: string; detail?: string } | null;
    theme: ResolvedTheme;
    onUseSuggestion: (text: string) => void;
  } = $props();

  const SUGGESTIONS = [
    {
      title: 'Analyze my sleep last week',
      description: 'Data Science → Health Expert + Coach',
      prompt: 'I want to understand my sleep data last week and know how I can improve my sleep.'
    },
    {
      title: 'Interpret my trends',
      description: 'Computed findings with cautious interpretation',
      prompt:
        'What does my HRV and resting heart rate trend over the past three weeks suggest, and what should I ask my doctor?'
    },
    {
      title: 'Build a coaching plan',
      description: 'Goals, habits, and progress tracking',
      prompt:
        'Help me set a realistic sleep and activity goal for the next two weeks and track my progress.'
    },
    {
      title: 'Assess a symptom question',
      description: 'Red-flag screening and clinician questions',
      prompt:
        'I have had a mild headache for two days. What symptoms should prompt me to seek urgent care?'
    }
  ] as const;

  let messagesEl: HTMLDivElement | undefined = $state();

  const liveText = $derived(messageText(liveMessage ?? undefined));
  const visibleEntries = $derived(
    (view?.entries ?? []).filter((entry) => {
      if (entry.kind === 'pi.system') return false;
      const message = entry.model?.[0];
      if (message?.role === 'toolResult') return Boolean(chartFromDetails(message.details));
      if (message?.role === 'assistant') {
        return Boolean(messageText(message) || message.errorMessage);
      }
      return true;
    })
  );

  $effect(() => {
    // Track streaming updates and keep the message pane pinned to the bottom.
    view?.entries.length;
    liveText;
    tick().then(() => {
      if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
    });
  });
</script>

{#snippet assistantMessage(message: Message, streaming: boolean)}
  {@const text = messageText(message)}
  {@const charts = !streaming ? extractVegaLiteSpecs(text) : []}
  <div class="min-w-0 space-y-2">
    {#if text}
      <div class={streaming ? 'opacity-95' : undefined}>
        <Markdown content={text} />
      </div>
    {/if}
    {#if charts.length > 0}
      <div class="mt-3 space-y-3">
        {#each charts as chart, index (index)}
          {#if chart.valid && chart.spec}
            <VegaLiteChart spec={chart.spec} dark={theme === 'dark'} />
          {:else}
            <div class="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              Chart spec rejected: {chart.error}
            </div>
          {/if}
        {/each}
      </div>
    {/if}
    {#if message.errorMessage}
      <p class="text-xs text-destructive">{message.errorMessage}</p>
    {/if}
    {#if streaming}
      <div class="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <LoaderCircle class="h-3 w-3 animate-spin" /> Streaming…
      </div>
    {/if}
    {#if !text && !message.errorMessage && !streaming}
      <p class="text-xs italic text-muted-foreground">(empty response)</p>
    {/if}
  </div>
{/snippet}

{#snippet renderEntry(entry: EntryRecord)}
  {@const message = entry.model?.[0]}
  {#if entry.kind === 'pi.compaction'}
    <div class="flex items-center justify-center">
      <Badge variant="outline" class="bg-background">
        <Sparkles class="mr-1 h-3 w-3" /> Context compacted · raw history kept searchable
      </Badge>
    </div>
  {:else if entry.kind === 'pi.reset' || entry.kind === 'pi.system'}
    {#if entry.kind === 'pi.reset'}
      <div class="flex items-center gap-3 text-[11px] uppercase tracking-wide text-muted-foreground">
        <Separator class="flex-1" /> New context <Separator class="flex-1" />
      </div>
    {/if}
  {:else if message?.role === 'user'}
    <div class="flex justify-end gap-2.5">
      <div class="max-w-[85%] rounded-2xl rounded-br-md bg-primary px-4 py-2.5 text-sm text-primary-foreground shadow-sm">
        <div class="whitespace-pre-wrap break-words">{messageText(message)}</div>
      </div>
      <div class="mt-0.5 hidden h-7 w-7 shrink-0 items-center justify-center rounded-full bg-secondary text-secondary-foreground sm:flex">
        <User class="h-3.5 w-3.5" />
      </div>
    </div>
  {:else if message?.role === 'assistant'}
    <div class="flex gap-2.5">
      <div class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
        <Bot class="h-3.5 w-3.5" />
      </div>
      <div class="min-w-0 max-w-[88%] rounded-2xl rounded-tl-md border bg-card px-4 py-2.5 shadow-sm">
        {@render assistantMessage(message, false)}
      </div>
    </div>
  {:else if message?.role === 'toolResult'}
    {@const toolChart = chartFromDetails(message.details)}
    {#if toolChart}
      <div class="ml-9 max-w-[88%] space-y-2">
        {#if toolChart.valid && toolChart.spec}
          <VegaLiteChart
            spec={toolChart.spec}
            source={toolChart.path ? `Saved to artifacts/${toolChart.path}` : undefined}
            dark={theme === 'dark'}
          />
        {:else}
          <div class="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            Chart spec rejected: {toolChart.error}
          </div>
        {/if}
      </div>
    {/if}
  {:else}
    <div class="rounded-lg border border-dashed px-3 py-2 text-xs text-muted-foreground">
      {entry.kind}
    </div>
  {/if}
{/snippet}

<div bind:this={messagesEl} class="scroll-thin min-h-0 flex-1 overflow-y-auto">
  <div class="mx-auto max-w-3xl space-y-5 px-3 py-6 sm:px-5">
    {#if loading}
      <div class="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
        <LoaderCircle class="h-4 w-4 animate-spin" /> Loading workspace…
      </div>
    {:else if !view}
      <div class="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
        <LoaderCircle class="h-4 w-4 animate-spin" /> Connecting to conversation…
      </div>
    {:else}
      {#if view.before}
        <p class="rounded-md bg-muted/50 px-3 py-2 text-center text-[11px] text-muted-foreground">
          Earlier transcript entries are outside the UI window. The agent can still retrieve them with
          <code class="rounded bg-background px-1">search_history</code>.
        </p>
      {/if}

      {#if visibleEntries.length === 0 && !liveText && !busy}
        <div class="mx-auto max-w-xl py-10 text-center">
          <div class="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-primary text-primary-foreground">
            <Bot class="h-6 w-6" />
          </div>
          <h2 class="text-xl font-semibold tracking-tight">Your personal health agent</h2>
          <p class="mt-1.5 text-sm text-muted-foreground">
            One orchestrator routes to Data Science, Health Expert, and Health Coach specialists over local
            <code class="rounded bg-muted px-1">/workspace/health-data</code>.
          </p>
          <div class="mt-6 grid gap-2 text-left sm:grid-cols-2">
            {#each SUGGESTIONS as suggestion (suggestion.title)}
              <button
                type="button"
                class="rounded-xl border bg-card px-3 py-2.5 text-left text-sm transition hover:bg-accent"
                onclick={() => onUseSuggestion(suggestion.prompt)}
              >
                <span class="font-medium">{suggestion.title}</span>
                <span class="mt-0.5 block text-xs text-muted-foreground">{suggestion.description}</span>
              </button>
            {/each}
          </div>
        </div>
      {/if}

      {#each visibleEntries as entry (entry.id)}
        {@render renderEntry(entry)}
      {/each}

      {#if liveMessage && liveText}
        <div class="flex gap-2.5">
          <div class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
            <Bot class="h-3.5 w-3.5" />
          </div>
          <div class="min-w-0 max-w-[88%] rounded-2xl rounded-tl-md border bg-card px-4 py-2.5 shadow-sm">
            {@render assistantMessage(liveMessage, true)}
          </div>
        </div>
      {/if}

      {#if busy && !liveText}
        <div class="flex gap-2.5">
          <div class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
            <Bot class="h-3.5 w-3.5" />
          </div>
          <div class="flex items-center gap-2 rounded-2xl rounded-tl-md border bg-card px-4 py-3 text-xs text-muted-foreground shadow-sm">
            <LoaderCircle class="h-3.5 w-3.5 animate-spin" /> Working…
          </div>
        </div>
      {/if}

      {#if retry}
        <p class="ml-9 text-xs text-amber-700 dark:text-amber-400">
          Model request failed, retrying: {retry.error ?? 'temporary error'}
        </p>
      {/if}

      {#if runFailure}
        <div class="rounded-xl border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm">
          <div class="font-medium text-destructive">Run ended without an answer: {runFailure.reason}</div>
          {#if runFailure.detail}
            <div class="mt-1 break-words text-xs text-muted-foreground">{runFailure.detail}</div>
          {/if}
        </div>
      {/if}
    {/if}
  </div>
</div>
