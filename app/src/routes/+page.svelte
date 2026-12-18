<script lang="ts">
  import { onMount } from 'svelte';
  import {
    Brain,
    Check,
    ChevronDown,
    FileText,
    GitFork,
    LoaderCircle,
    LogOut,
    Menu,
    Monitor,
    Moon,
    Send,
    Sparkles,
    Square,
    Sun
  } from '@lucide/svelte';
  import ArtifactsDrawer from '$lib/components/ArtifactsDrawer.svelte';
  import ChatStream from '$lib/components/ChatStream.svelte';
  import ConversationSidebar from '$lib/components/ConversationSidebar.svelte';
  import ProfileMemoryDialog from '$lib/components/ProfileMemoryDialog.svelte';
  import { inboxText } from '$lib/messages';
  import {
    THEME_STORAGE_KEY,
    applyTheme,
    parseThemeMode,
    resolveTheme,
    type ThemeMode
  } from '$lib/theme';
  import { Badge } from '$lib/components/ui/badge';
  import { Button } from '$lib/components/ui/button';
  import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger
  } from '$lib/components/ui/dropdown-menu';
  import { Sheet } from '$lib/components/ui/sheet';
  import { Textarea } from '$lib/components/ui/textarea';
  import { cn } from '$lib/utils';
  import type {
    ArtifactInfo,
    ConversationSummary,
    ConversationView,
    MemoryItem,
    Message
  } from '$lib/types';

  type LiveState = {
    run?: unknown;
    generation?: { attempt?: number; message?: Message; retry?: { error?: string; at?: number } };
    compactions?: Array<{ trigger: string; attempt: number; blocking?: boolean }>;
    compactionFailure?: { trigger: string; error: string };
    runFailure?: { reason: string; detail?: string };
  };

  type InboxItem = {
    id: number;
    mode: 'steer' | 'followUp' | 'write';
    content?: unknown;
  };

  let conversations = $state<ConversationSummary[]>([]);
  let selectedId = $state<number | null>(null);
  let view = $state<ConversationView | null>(null);
  let memory = $state<MemoryItem[]>([]);
  let health = $state<{ agent: string; model: string } | null>(null);
  let artifacts = $state<ArtifactInfo[]>([]);
  let loading = $state(true);
  let sending = $state(false);
  let errorMessage = $state('');
  let streamError = $state('');
  let draft = $state('');
  let queueMode = $state<'followUp' | 'steer'>('followUp');
  let sidebarOpen = $state(false);
  let artifactsOpen = $state(false);
  let artifactsLoading = $state(false);
  let memoryOpen = $state(false);
  let themeMode = $state<ThemeMode>('system');
  let systemPrefersDark = $state(false);

  let eventSource: EventSource | null = null;
  let wasBusy = false;

  const resolvedTheme = $derived(resolveTheme(themeMode, systemPrefersDark));
  const selectedSummary = $derived(conversations.find((c) => c.id === selectedId) ?? null);
  const live = $derived((view?.docs?.['pi.live'] ?? {}) as LiveState);
  const busy = $derived(Boolean(live.run));
  const liveMessage = $derived((live.generation?.message ?? null) as Message | null);
  const compactions = $derived(Array.isArray(live.compactions) ? live.compactions : []);
  const compactionFailure = $derived(live.compactionFailure ?? null);
  const runFailure = $derived(live.runFailure ?? null);
  const inboxItems = $derived(
    Array.isArray((view?.docs?.['pi.inbox'] as { items?: unknown } | undefined)?.items)
      ? ((view!.docs['pi.inbox'].items as InboxItem[]) ?? [])
      : []
  );

  $effect(() => {
    applyTheme(resolvedTheme);
  });

  $effect(() => {
    const isBusy = busy;
    if (isBusy !== wasBusy) {
      wasBusy = isBusy;
      if (!isBusy) {
        void refreshConversations();
        void refreshMemory();
      }
    }
  });

  onMount(() => {
    themeMode = parseThemeMode(localStorage.getItem(THEME_STORAGE_KEY));
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    systemPrefersDark = media.matches;
    const onSystemThemeChange = (event: MediaQueryListEvent) => {
      systemPrefersDark = event.matches;
    };
    media.addEventListener('change', onSystemThemeChange);
    void bootstrap();
    return () => {
      media.removeEventListener('change', onSystemThemeChange);
      closeStream();
    };
  });

  function setThemeMode(mode: ThemeMode) {
    themeMode = mode;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {
      // Theme still applies for this session.
    }
  }

  async function bootstrap() {
    await Promise.all([loadHealth(), refreshConversations(), refreshMemory()]);
    loading = false;
    if (conversations.length === 0) {
      await newConversation();
      return;
    }
    const saved = Number(localStorage.getItem('agent.selectedConversation'));
    const target = conversations.find((c) => c.id === saved) ?? conversations[0];
    selectConversation(target.id);
  }

  async function api<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, init);
    const data = (await response.json().catch(() => ({}))) as T & { error?: string };
    if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
    return data;
  }

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  async function loadHealth() {
    try {
      health = await api<{ agent: string; model: string }>('/api/health');
    } catch {
      // Header falls back to defaults.
    }
  }

  async function refreshConversations() {
    try {
      const data = await api<{ conversations: ConversationSummary[] }>('/api/conversations');
      conversations = data.conversations;
    } catch (error) {
      errorMessage = errorText(error);
    }
  }

  async function refreshMemory() {
    try {
      const data = await api<{ items: MemoryItem[] }>('/api/memory');
      memory = data.items;
    } catch {
      // Non-fatal.
    }
  }

  function closeStream() {
    eventSource?.close();
    eventSource = null;
    streamError = '';
  }

  function connectStream(id: number) {
    closeStream();
    const source = new EventSource(`/api/conversations/${id}/stream`);
    eventSource = source;

    const onViewEvent = (event: Event) => {
      if (selectedId !== id) return;
      const payload = parseEvent(event);
      if (payload?.value) {
        view = payload.value as ConversationView;
        streamError = '';
      }
    };
    source.addEventListener('snapshot', onViewEvent);
    source.addEventListener('update', onViewEvent);
    source.addEventListener('stream_error', (event) => {
      const payload = parseEvent(event);
      streamError = payload?.error ?? 'Stream error';
    });
    source.onerror = () => {
      if (selectedId === id) streamError = 'Connection interrupted — reconnecting…';
    };
  }

  function parseEvent(event: Event): any | null {
    const data = (event as MessageEvent).data;
    if (!data) return null;
    try {
      return JSON.parse(data);
    } catch {
      return null;
    }
  }

  function selectConversation(id: number) {
    selectedId = id;
    view = null;
    streamError = '';
    localStorage.setItem('agent.selectedConversation', String(id));
    connectStream(id);
    sidebarOpen = false;
    void refreshMemory();
  }

  async function newConversation() {
    errorMessage = '';
    try {
      const data = await api<{ id: number }>('/api/conversations', { method: 'POST' });
      await refreshConversations();
      selectConversation(data.id);
    } catch (error) {
      errorMessage = errorText(error);
    }
  }

  async function forkConversation(id: number = selectedId ?? 0) {
    if (!id) return;
    errorMessage = '';
    try {
      const data = await api<{ id: number }>(`/api/conversations/${id}/fork`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({})
      });
      await refreshConversations();
      selectConversation(data.id);
    } catch (error) {
      errorMessage = errorText(error);
    }
  }

  async function sendMessage() {
    const content = draft.trim();
    if (!content || !selectedId || sending) return;
    errorMessage = '';
    sending = true;
    try {
      await api(`/api/conversations/${selectedId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          content,
          whenBusy: queueMode,
          requestId: crypto.randomUUID()
        })
      });
      draft = '';
    } catch (error) {
      errorMessage = errorText(error);
    } finally {
      sending = false;
    }
  }

  function onComposerKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void sendMessage();
    }
  }

  async function abortRun() {
    if (!selectedId) return;
    try {
      await api(`/api/conversations/${selectedId}/abort`, { method: 'POST' });
    } catch (error) {
      errorMessage = errorText(error);
    }
  }

  async function compactNow() {
    if (!selectedId) return;
    errorMessage = '';
    try {
      await api(`/api/conversations/${selectedId}/compact`, { method: 'POST' });
      memoryOpen = false;
    } catch (error) {
      errorMessage = errorText(error);
    }
  }

  async function refreshArtifacts() {
    artifactsLoading = true;
    try {
      const data = await api<{ artifacts: ArtifactInfo[] }>('/api/artifacts');
      artifacts = data.artifacts;
    } catch (error) {
      errorMessage = errorText(error);
    } finally {
      artifactsLoading = false;
    }
  }

  function openArtifacts() {
    artifactsOpen = true;
    void refreshArtifacts();
  }

  async function logout() {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } finally {
      window.location.href = '/login';
    }
  }

  function useSuggestion(text: string) {
    draft = text;
  }
</script>

<svelte:head>
  <title>{health?.agent ?? 'Agent'} · Blueprint</title>
</svelte:head>

<!-- Mobile navigation sheet -->
<Sheet bind:open={sidebarOpen} side="left" title="Conversations" class="max-w-[18rem]">
  <ConversationSidebar
    {conversations}
    {selectedId}
    memoryCount={memory.length}
    {compactions}
    {compactionFailure}
    onNewConversation={() => void newConversation()}
    onSelectConversation={selectConversation}
    onForkConversation={(id) => void forkConversation(id)}
    onOpenMemory={() => {
      void refreshMemory();
      memoryOpen = true;
    }}
    onOpenArtifacts={openArtifacts}
  />
</Sheet>

<!-- Artifacts drawer -->
<ArtifactsDrawer
  bind:open={artifactsOpen}
  {artifacts}
  loading={artifactsLoading}
  onRefresh={() => void refreshArtifacts()}
/>

<!-- Memory & context dialog -->
<ProfileMemoryDialog
  bind:open={memoryOpen}
  {memory}
  {compactions}
  {compactionFailure}
  {selectedId}
  {busy}
  onCompact={() => void compactNow()}
/>

<div class="flex h-dvh overflow-hidden bg-background">
  <aside class="hidden w-72 shrink-0 border-r bg-muted/20 md:flex">
    <ConversationSidebar
      {conversations}
      {selectedId}
      memoryCount={memory.length}
      {compactions}
      {compactionFailure}
      onNewConversation={() => void newConversation()}
      onSelectConversation={selectConversation}
      onForkConversation={(id) => void forkConversation(id)}
      onOpenMemory={() => {
        void refreshMemory();
        memoryOpen = true;
      }}
      onOpenArtifacts={openArtifacts}
    />
  </aside>

  <div class="flex min-w-0 flex-1 flex-col">
    <header class="flex h-14 shrink-0 items-center gap-2 border-b px-3">
      <Button variant="ghost" size="icon" class="md:hidden" onclick={() => (sidebarOpen = true)} aria-label="Open conversations">
        <Menu class="h-4 w-4" />
      </Button>
      <div class="min-w-0 flex-1">
        <div class="flex items-center gap-2">
          <span class="truncate text-sm font-semibold">{health?.agent ?? 'Assistant'}</span>
          {#if busy}
            <Badge variant="secondary" class="gap-1">
              <LoaderCircle class="h-3 w-3 animate-spin" /> Working
            </Badge>
          {/if}
          {#if compactions.length > 0}
            <Badge variant="outline" class="hidden gap-1 sm:inline-flex">
              <Sparkles class="h-3 w-3" /> Compacting
            </Badge>
          {/if}
        </div>
        <div class="truncate text-[11px] text-muted-foreground">
          {selectedSummary?.title ?? 'New conversation'}
          {#if health?.model}<span class="hidden sm:inline"> · {health.model}</span>{/if}
        </div>
      </div>

      <Button variant="outline" size="sm" class="hidden sm:inline-flex" onclick={openArtifacts}>
        <FileText class="h-3.5 w-3.5" /> Artifacts
      </Button>
      <Button
        variant="outline"
        size="sm"
        class="hidden sm:inline-flex"
        onclick={() => {
          void refreshMemory();
          memoryOpen = true;
        }}
      >
        <Brain class="h-3.5 w-3.5" /> Memory
        <Badge variant="secondary" class="ml-0.5">{memory.length}</Badge>
      </Button>

      <DropdownMenu>
        <DropdownMenuTrigger
          class="inline-flex h-8 w-8 items-center justify-center rounded-md border bg-background transition hover:bg-accent"
          ariaLabel={`Appearance: ${themeMode}`}
        >
          {#if themeMode === 'system'}
            <Monitor class="h-4 w-4" />
          {:else if themeMode === 'dark'}
            <Moon class="h-4 w-4" />
          {:else}
            <Sun class="h-4 w-4" />
          {/if}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setThemeMode('system')}>
            <Monitor class="h-4 w-4" /> System
            {#if themeMode === 'system'}<Check class="ml-auto h-4 w-4" />{/if}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setThemeMode('light')}>
            <Sun class="h-4 w-4" /> Light
            {#if themeMode === 'light'}<Check class="ml-auto h-4 w-4" />{/if}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setThemeMode('dark')}>
            <Moon class="h-4 w-4" /> Dark
            {#if themeMode === 'dark'}<Check class="ml-auto h-4 w-4" />{/if}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu>
        <DropdownMenuTrigger
          class="inline-flex h-8 w-8 items-center justify-center rounded-md border bg-background transition hover:bg-accent"
          ariaLabel="More actions"
        >
          <ChevronDown class="h-4 w-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => void forkConversation()}>
            <GitFork class="h-4 w-4" /> Fork from latest
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => {
            void refreshMemory();
            memoryOpen = true;
          }}>
            <Brain class="h-4 w-4" /> Profile memory & context
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={openArtifacts}>
            <FileText class="h-4 w-4" /> Artifacts
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void logout()}>
            <LogOut class="h-4 w-4" /> Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </header>

    {#if errorMessage}
      <div class="flex items-center justify-between gap-3 border-b bg-destructive/10 px-4 py-2 text-xs text-destructive">
        <span class="min-w-0 break-words">{errorMessage}</span>
        <button type="button" class="shrink-0 font-medium underline" onclick={() => (errorMessage = '')}>dismiss</button>
      </div>
    {/if}
    {#if streamError}
      <div class="border-b bg-amber-500/10 px-4 py-1.5 text-[11px] text-amber-700 dark:text-amber-400">
        {streamError}
      </div>
    {/if}

    <ChatStream
      {loading}
      {view}
      {liveMessage}
      {busy}
      retry={live.generation?.retry ?? null}
      {runFailure}
      theme={resolvedTheme}
      onUseSuggestion={useSuggestion}
    />

    <div class="shrink-0 border-t bg-background p-3">
      <div class="mx-auto max-w-3xl">
        {#if inboxItems.length > 0}
          <div class="mb-2 flex flex-wrap items-center gap-1.5">
            <span class="text-[11px] font-medium text-muted-foreground">Queued:</span>
            {#each inboxItems as item (item.id)}
              <Badge variant="outline" class="max-w-[16rem] truncate font-normal">
                {item.mode === 'write' ? 'display update' : `${item.mode}: ${inboxText(item)}`}
              </Badge>
            {/each}
          </div>
        {/if}

        <div class="rounded-xl border bg-background shadow-sm focus-within:ring-2 focus-within:ring-ring/40">
          <Textarea
            bind:value={draft}
            onkeydown={onComposerKeydown}
            placeholder={selectedId ? 'Message your agent… (Enter to send, Shift+Enter for a new line)' : 'Select a conversation…'}
            rows={1}
            class="max-h-48 min-h-[52px] resize-none border-0 bg-transparent px-3.5 py-3 shadow-none focus-visible:ring-0"
            disabled={!selectedId}
          />
          <div class="flex flex-wrap items-center justify-between gap-2 px-2.5 pb-2.5">
            <div class="flex items-center gap-1.5">
              <span class="hidden text-[11px] text-muted-foreground sm:inline">If busy:</span>
              <div class="flex rounded-lg border bg-muted/40 p-0.5 text-[11px]">
                <button
                  type="button"
                  class={cn(
                    'rounded-md px-2 py-1 font-medium transition',
                    queueMode === 'followUp'
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                  onclick={() => (queueMode = 'followUp')}
                  title="Queue this message and run it after the current run finishes"
                >
                  Follow-up
                </button>
                <button
                  type="button"
                  class={cn(
                    'rounded-md px-2 py-1 font-medium transition',
                    queueMode === 'steer'
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                  onclick={() => (queueMode = 'steer')}
                  title="Inject this message after the current tool round"
                >
                  Steer
                </button>
              </div>
            </div>
            <div class="flex items-center gap-2">
              {#if busy}
                <Button variant="outline" size="sm" onclick={() => void abortRun()}>
                  <Square class="h-3.5 w-3.5" /> Stop
                </Button>
              {/if}
              <Button
                size="sm"
                onclick={() => void sendMessage()}
                disabled={!selectedId || !draft.trim() || sending}
              >
                {#if sending}
                  <LoaderCircle class="h-3.5 w-3.5 animate-spin" />
                {:else}
                  <Send class="h-3.5 w-3.5" />
                {/if}
                Send
              </Button>
            </div>
          </div>
        </div>
        <p class="mt-1.5 text-center text-[10px] text-muted-foreground">
          Pi Durable · single-process SQLite · tools scoped to /workspace · generated files appear in Artifacts
        </p>
      </div>
    </div>
  </div>
</div>
