# Probe 149 — one workspace per feature (herdr 0.9.5, from the shell)

Question (NUT-149, D22 trail): can a second agent of a branch that already has a worktree land in that
worktree's workspace, without a second worktree and without a second workspace, using only what herdr
0.9.5 already offers? Decision taken beforehand: the implicit default (A) — a launch whose branch already
has a worktree reuses it — unless herdr's API forces an explicit parameter (B).

Setting: a disposable clone `/tmp/probe-149` of `pi-herdr` (commit `aa71507`), the worktrees under
`/tmp/probe-149-wt/`, the live herdr server (session of the orchestrator), everything through the CLI.
Commands and answers are verbatim, in order; `[exit N]` is the exit status. Everything opened here was
closed at the end (last block). Note: `herdr worktree create` for a repository herdr did not know opened,
besides the worktree's workspace, an empty source workspace `w8Q` "probe-149" for the clone itself (the
residual of #51) — closed in the cleanup.

## Answers

1. `herdr worktree create` with a branch that ALREADY has a linked worktree **fails** — git's own refusal,
   travelled as `worktree_create_failed`; neither a reuse nor a second worktree (other path: `'probe-149-a'
   is already used by worktree at '/tmp/probe-149-wt/a'`; same path: `'/tmp/probe-149-wt/a' already exists`).
   What reuses is `herdr worktree open`: for an already-open worktree it answers `already_open:true` with
   the SAME workspace (`w8R`) and its root pane — the owner's pane, not a new one. `--workspace` and
   `--cwd` are mutually exclusive there (usage error, exit 2).
2. `herdr agent start --pane <id>` lands in an existing workspace with the linked worktree as cwd **when the
   pane was opened there with that cwd**: `herdr tab create --workspace <ws> --cwd <checkout>` answers a
   pane whose `cwd` is the checkout (no `linked_worktree_source` refusal), and `agent start` on it answers
   `cwd":"/tmp/probe-149-wt/a"`, `interactive_ready:true` — in the worktree's own workspace (`w8R:p2`, tab 2)
   and in a workspace created beforehand (`w8S:p2`).
3. The label is **stable**: with three tabs and two agents sharing `w8R`, `workspace get w8R` and
   `workspace list` keep `"label":"probe-149-a"`; `worktree.list` keeps one entry for the branch with
   `open_workspace_id":"w8R"`.
4. For the close rule: `tab close` of a tab with a live agent closes it (the agent is gone:
   `agent_not_found`); `worktree remove --workspace <ws>` with another agent still live in that workspace
   **succeeds unforced** (`forced:false`) and takes the whole workspace with it (`workspace_not_found`
   afterwards) — herdr does not protect the other agents; the extension must.

Conclusion: A holds. The recipe is `tab.create {workspace_id: <owner's workspace>, cwd: <checkout>, label,
focus:false}` → `agent.start` on its root pane — no new parameter.

## Transcript


```text
$ herdr --version
herdr 0.9.5
[exit 0]
```

```text
$ herdr worktree create --cwd /tmp/probe-149 --branch probe-149-a --path /tmp/probe-149-wt/a --label probe-149-a --no-focus --trust-repository
{"id":"cli:worktree:create","result":{"root_pane":{"agent_status":"unknown","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","pane_id":"w8R:p1","revision":0,"scroll":{"max_offset_from_bottom":0,"offset_from_bottom":0,"viewport_rows":43},"tab_id":"w8R:t1","terminal_id":"term_663b17c5823d353","workspace_id":"w8R"},"tab":{"agent_status":"unknown","focused":false,"label":"1","number":1,"pane_count":1,"tab_id":"w8R:t1","workspace_id":"w8R"},"type":"worktree_created","workspace":{"active_tab_id":"w8R:t1","agent_status":"unknown","focused":false,"label":"probe-149-a","number":9,"pane_count":1,"tab_count":1,"workspace_id":"w8R","worktree":{"checkout_path":"/tmp/probe-149-wt/a","is_linked_worktree":true,"repo_key":"/tmp/probe-149/.git","repo_name":"probe-149","repo_root":"/tmp/probe-149"}},"worktree":{"branch":"probe-149-a","is_bare":false,"is_detached":false,"is_linked_worktree":true,"is_prunable":false,"label":"probe-149","open_workspace_id":"w8R","path":"/tmp/probe-149-wt/a"}}}
[exit 0]
```

### 1b: same branch, other path


```text
$ herdr worktree create --cwd /tmp/probe-149 --branch probe-149-a --path /tmp/probe-149-wt/a2 --label probe-149-a2 --no-focus --trust-repository
{"error":{"code":"worktree_create_failed","message":"Preparing worktree (checking out 'probe-149-a')\nfatal: 'probe-149-a' is already used by worktree at '/tmp/probe-149-wt/a'"},"id":"cli:worktree:create"}
[exit 1]
```

### 1c: same branch, same path


```text
$ herdr worktree create --cwd /tmp/probe-149 --branch probe-149-a --path /tmp/probe-149-wt/a --label probe-149-a --no-focus --trust-repository
{"error":{"code":"worktree_create_failed","message":"Preparing worktree (checking out 'probe-149-a')\nfatal: '/tmp/probe-149-wt/a' already exists"},"id":"cli:worktree:create"}
[exit 1]
```

```text
$ git -C /tmp/probe-149 worktree list
/tmp/probe-149      aa71507 [main]
/tmp/probe-149-wt/a aa71507 [probe-149-a]
[exit 0]
```

```text
$ herdr worktree list
{"id":"cli:worktree:list","result":{"source":{"repo_key":"/home/kx/dev/pi-herdr/.git","repo_name":"pi-herdr","repo_root":"/home/kx/dev/pi-herdr","source_checkout_path":"/home/kx/dev/pi-herdr","source_workspace_id":"w5Q"},"type":"worktree_list","worktrees":[{"branch":"main","is_bare":false,"is_detached":false,"is_linked_worktree":false,"is_prunable":false,"label":"pi-herdr","open_workspace_id":"w5Q","path":"/home/kx/dev/pi-herdr"},{"branch":"nut-149","is_bare":false,"is_detached":false,"is_linked_worktree":true,"is_prunable":false,"label":"pi-herdr","open_workspace_id":"w8P","path":"/home/kx/.local/share/herdr/worktrees/pi-herdr/nut-149"}]}}
[exit 0]
```

```text
$ herdr worktree list --cwd /tmp/probe-149
{"id":"cli:worktree:list","result":{"source":{"repo_key":"/tmp/probe-149/.git","repo_name":"probe-149","repo_root":"/tmp/probe-149","source_checkout_path":"/tmp/probe-149","source_workspace_id":"w8Q"},"type":"worktree_list","worktrees":[{"branch":"main","is_bare":false,"is_detached":false,"is_linked_worktree":false,"is_prunable":false,"label":"probe-149","open_workspace_id":"w8Q","path":"/tmp/probe-149"},{"branch":"probe-149-a","is_bare":false,"is_detached":false,"is_linked_worktree":true,"is_prunable":false,"label":"probe-149","open_workspace_id":"w8R","path":"/tmp/probe-149-wt/a"}]}}
[exit 0]
```

### 1d: worktree open of the existing worktree (no --workspace)


```text
$ herdr worktree open --cwd /tmp/probe-149 --path /tmp/probe-149-wt/a --label probe-149-a --no-focus --trust-repository
{"id":"cli:worktree:open","result":{"already_open":true,"root_pane":{"agent_status":"unknown","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","pane_id":"w8R:p1","revision":1,"scroll":{"max_offset_from_bottom":0,"offset_from_bottom":0,"viewport_rows":43},"tab_id":"w8R:t1","terminal_id":"term_663b17c5823d353","terminal_title":"/tmp/probe-149-wt/a - fish","terminal_title_stripped":"/tmp/probe-149-wt/a - fish","workspace_id":"w8R"},"tab":{"agent_status":"unknown","focused":false,"label":"1","number":1,"pane_count":1,"tab_id":"w8R:t1","workspace_id":"w8R"},"type":"worktree_opened","workspace":{"active_tab_id":"w8R:t1","agent_status":"unknown","focused":false,"label":"probe-149-a","number":9,"pane_count":1,"tab_count":1,"workspace_id":"w8R","worktree":{"checkout_path":"/tmp/probe-149-wt/a","is_linked_worktree":true,"repo_key":"/tmp/probe-149/.git","repo_name":"probe-149","repo_root":"/tmp/probe-149"}},"worktree":{"branch":"probe-149-a","is_bare":false,"is_detached":false,"is_linked_worktree":true,"is_prunable":false,"label":"probe-149","open_workspace_id":"w8R","path":"/tmp/probe-149-wt/a"}}}
[exit 0]
```

### 1e: worktree open again, into the worktree's own workspace


```text
$ herdr worktree open --cwd /tmp/probe-149 --workspace w8R --path /tmp/probe-149-wt/a --label probe-149-a --no-focus --trust-repository
usage: herdr worktree open [--workspace ID | --cwd PATH] (--path PATH | --branch NAME) [--label TEXT] [--focus] [--no-focus] [--trust-repository]
[exit 2]
```

### 1f: worktree open by branch only


```text
$ herdr worktree open --cwd /tmp/probe-149 --branch probe-149-a --no-focus --trust-repository
{"id":"cli:worktree:open","result":{"already_open":true,"root_pane":{"agent_status":"unknown","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","pane_id":"w8R:p1","revision":1,"scroll":{"max_offset_from_bottom":0,"offset_from_bottom":0,"viewport_rows":43},"tab_id":"w8R:t1","terminal_id":"term_663b17c5823d353","terminal_title":"/tmp/probe-149-wt/a - fish","terminal_title_stripped":"/tmp/probe-149-wt/a - fish","workspace_id":"w8R"},"tab":{"agent_status":"unknown","focused":false,"label":"1","number":1,"pane_count":1,"tab_id":"w8R:t1","workspace_id":"w8R"},"type":"worktree_opened","workspace":{"active_tab_id":"w8R:t1","agent_status":"unknown","focused":false,"label":"probe-149-a","number":9,"pane_count":1,"tab_count":1,"workspace_id":"w8R","worktree":{"checkout_path":"/tmp/probe-149-wt/a","is_linked_worktree":true,"repo_key":"/tmp/probe-149/.git","repo_name":"probe-149","repo_root":"/tmp/probe-149"}},"worktree":{"branch":"probe-149-a","is_bare":false,"is_detached":false,"is_linked_worktree":true,"is_prunable":false,"label":"probe-149","open_workspace_id":"w8R","path":"/tmp/probe-149-wt/a"}}}
[exit 0]
```

```text
$ herdr worktree list --cwd /tmp/probe-149
{"id":"cli:worktree:list","result":{"source":{"repo_key":"/tmp/probe-149/.git","repo_name":"probe-149","repo_root":"/tmp/probe-149","source_checkout_path":"/tmp/probe-149","source_workspace_id":"w8Q"},"type":"worktree_list","worktrees":[{"branch":"main","is_bare":false,"is_detached":false,"is_linked_worktree":false,"is_prunable":false,"label":"probe-149","open_workspace_id":"w8Q","path":"/tmp/probe-149"},{"branch":"probe-149-a","is_bare":false,"is_detached":false,"is_linked_worktree":true,"is_prunable":false,"label":"probe-149","open_workspace_id":"w8R","path":"/tmp/probe-149-wt/a"}]}}
[exit 0]
```

```text
$ herdr workspace list
{"id":"cli:workspace:list","result":{"type":"workspace_list","workspaces":[{"active_tab_id":"w5T:t1","agent_status":"idle","focused":false,"label":"Cortex","number":1,"pane_count":1,"tab_count":1,"workspace_id":"w5T"},{"active_tab_id":"w5Q:t1","agent_status":"working","focused":true,"label":"pi-herdr","number":2,"pane_count":2,"tab_count":2,"workspace_id":"w5Q","worktree":{"checkout_path":"/home/kx/dev/pi-herdr","is_linked_worktree":false,"repo_key":"/home/kx/dev/pi-herdr/.git","repo_name":"pi-herdr","repo_root":"/home/kx/dev/pi-herdr"}},{"active_tab_id":"w5J:t1","agent_status":"working","focused":false,"label":"nyx","number":3,"pane_count":2,"tab_count":1,"workspace_id":"w5J","worktree":{"checkout_path":"/home/kx/dev/nyx","is_linked_worktree":false,"repo_key":"/home/kx/dev/nyx/.git","repo_name":"nyx","repo_root":"/home/kx/dev/nyx"}},{"active_tab_id":"w7G:t1","agent_status":"unknown","focused":false,"label":"crawl","number":4,"pane_count":1,"tab_count":1,"workspace_id":"w7G"},{"active_tab_id":"w7J:t1","agent_status":"unknown","focused":false,"label":"scrap","number":5,"pane_count":1,"tab_count":1,"workspace_id":"w7J"},{"active_tab_id":"w5M:t1","agent_status":"idle","focused":false,"label":"webcare","number":6,"pane_count":4,"tab_count":4,"workspace_id":"w5M"},{"active_tab_id":"w8P:t1","agent_status":"working","focused":false,"label":"nut-149","number":7,"pane_count":1,"tab_count":1,"workspace_id":"w8P","worktree":{"checkout_path":"/home/kx/.local/share/herdr/worktrees/pi-herdr/nut-149","is_linked_worktree":true,"repo_key":"/home/kx/dev/pi-herdr/.git","repo_name":"pi-herdr","repo_root":"/home/kx/dev/pi-herdr"}},{"active_tab_id":"w8Q:t1","agent_status":"unknown","focused":false,"label":"probe-149","number":8,"pane_count":1,"tab_count":1,"workspace_id":"w8Q","worktree":{"checkout_path":"/tmp/probe-149","is_linked_worktree":false,"repo_key":"/tmp/probe-149/.git","repo_name":"probe-149","repo_root":"/tmp/probe-149"}},{"active_tab_id":"w8R:t1","agent_status":"unknown","focused":false,"label":"probe-149-a","number":9,"pane_count":1,"tab_count":1,"workspace_id":"w8R","worktree":{"checkout_path":"/tmp/probe-149-wt/a","is_linked_worktree":true,"repo_key":"/tmp/probe-149/.git","repo_name":"probe-149","repo_root":"/tmp/probe-149"}}]}}
[exit 0]
```

### 2a: a tab in the worktree's own workspace (w8R) with cwd = the checkout


```text
$ herdr tab create --workspace w8R --cwd /tmp/probe-149-wt/a --label probe-149-ag1 --no-focus
{"id":"cli:tab:create","result":{"root_pane":{"agent_status":"unknown","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","pane_id":"w8R:p2","revision":0,"scroll":{"max_offset_from_bottom":0,"offset_from_bottom":0,"viewport_rows":43},"tab_id":"w8R:t2","terminal_id":"term_663b17da48ee154","workspace_id":"w8R"},"tab":{"agent_status":"unknown","focused":false,"label":"probe-149-ag1","number":2,"pane_count":1,"tab_id":"w8R:t2","workspace_id":"w8R"},"type":"tab_created"}}
[exit 0]
```

### 2b: an existing workspace created first, then a tab with cwd = the linked worktree


```text
$ herdr workspace create --cwd /tmp/probe-149 --label probe-149-shared --no-focus
{"id":"cli:workspace:create","result":{"root_pane":{"agent_status":"unknown","cwd":"/tmp/probe-149","focused":false,"foreground_cwd":"/tmp/probe-149","pane_id":"w8S:p1","revision":0,"scroll":{"max_offset_from_bottom":0,"offset_from_bottom":0,"viewport_rows":43},"tab_id":"w8S:t1","terminal_id":"term_663b17da4aaa655","workspace_id":"w8S"},"tab":{"agent_status":"unknown","focused":false,"label":"1","number":1,"pane_count":1,"tab_id":"w8S:t1","workspace_id":"w8S"},"type":"workspace_created","workspace":{"active_tab_id":"w8S:t1","agent_status":"unknown","focused":false,"label":"probe-149-shared","number":10,"pane_count":1,"tab_count":1,"workspace_id":"w8S"}}}
[exit 0]
```

```text
$ herdr tab create --workspace w8S --cwd /tmp/probe-149-wt/a --label probe-149-ag2 --no-focus
{"id":"cli:tab:create","result":{"root_pane":{"agent_status":"unknown","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","pane_id":"w8S:p2","revision":0,"scroll":{"max_offset_from_bottom":0,"offset_from_bottom":0,"viewport_rows":43},"tab_id":"w8S:t2","terminal_id":"term_663b17dfc88ec56","workspace_id":"w8S"},"tab":{"agent_status":"unknown","focused":false,"label":"probe-149-ag2","number":2,"pane_count":1,"tab_id":"w8S:t2","workspace_id":"w8S"},"type":"tab_created"}}
[exit 0]
```

```text
$ herdr pane get w8R:p2
{"id":"cli:pane:get","result":{"pane":{"agent_status":"unknown","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","pane_id":"w8R:p2","revision":1,"scroll":{"max_offset_from_bottom":0,"offset_from_bottom":0,"viewport_rows":43},"tab_id":"w8R:t2","terminal_id":"term_663b17da48ee154","terminal_title":"/tmp/probe-149-wt/a - fish","terminal_title_stripped":"/tmp/probe-149-wt/a - fish","workspace_id":"w8R"},"type":"pane_info"}}
[exit 0]
```

```text
$ herdr pane get w8S:p2
{"id":"cli:pane:get","result":{"pane":{"agent_status":"unknown","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","pane_id":"w8S:p2","revision":0,"scroll":{"max_offset_from_bottom":0,"offset_from_bottom":0,"viewport_rows":43},"tab_id":"w8S:t2","terminal_id":"term_663b17dfc88ec56","workspace_id":"w8S"},"type":"pane_info"}}
[exit 0]
```

### agent start on both panes (pi, no extensions/skills/context)


```text
$ herdr agent start probe-149-ag1 --kind pi --pane w8R:p2 -- --no-extensions --no-skills --no-context-files
{"id":"cli:agent:start","result":{"agent":{"agent":"pi","agent_status":"idle","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","interactive_ready":true,"name":"probe-149-ag1","pane_id":"w8R:p2","revision":3,"state_change_seq":565,"tab_id":"w8R:t2","terminal_id":"term_663b17da48ee154","terminal_title":"π - a","terminal_title_stripped":"π - a","workspace_id":"w8R"},"argv":["pi","--no-extensions","--no-skills","--no-context-files"],"type":"agent_started"}}
[exit 0]
```

```text
$ herdr agent start probe-149-ag2 --kind pi --pane w8S:p2 -- --no-extensions --no-skills --no-context-files
{"id":"cli:agent:start","result":{"agent":{"agent":"pi","agent_status":"idle","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","interactive_ready":true,"name":"probe-149-ag2","pane_id":"w8S:p2","revision":3,"state_change_seq":566,"tab_id":"w8S:t2","terminal_id":"term_663b17dfc88ec56","terminal_title":"π - a","terminal_title_stripped":"π - a","workspace_id":"w8S"},"argv":["pi","--no-extensions","--no-skills","--no-context-files"],"type":"agent_started"}}
[exit 0]
```

```text
$ herdr agent get probe-149-ag1
{"id":"cli:agent:get","result":{"agent":{"agent":"pi","agent_status":"idle","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","interactive_ready":true,"name":"probe-149-ag1","pane_id":"w8R:p2","revision":3,"state_change_seq":565,"tab_id":"w8R:t2","terminal_id":"term_663b17da48ee154","terminal_title":"π - a","terminal_title_stripped":"π - a","workspace_id":"w8R"},"type":"agent_info"}}
[exit 0]
```

```text
$ herdr agent get probe-149-ag2
{"id":"cli:agent:get","result":{"agent":{"agent":"pi","agent_status":"idle","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","interactive_ready":true,"name":"probe-149-ag2","pane_id":"w8S:p2","revision":3,"state_change_seq":566,"tab_id":"w8S:t2","terminal_id":"term_663b17dfc88ec56","terminal_title":"π - a","terminal_title_stripped":"π - a","workspace_id":"w8S"},"type":"agent_info"}}
[exit 0]
```

```text
$ herdr pane get w8R:p2
{"id":"cli:pane:get","result":{"pane":{"agent":"pi","agent_status":"idle","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","pane_id":"w8R:p2","revision":3,"scroll":{"max_offset_from_bottom":0,"offset_from_bottom":0,"viewport_rows":43},"tab_id":"w8R:t2","terminal_id":"term_663b17da48ee154","terminal_title":"π - a","terminal_title_stripped":"π - a","workspace_id":"w8R"},"type":"pane_info"}}
[exit 0]
```

### 3: two agents in the worktree's workspace; is the label stable?


```text
$ herdr tab create --workspace w8R --cwd /tmp/probe-149-wt/a --label probe-149-ag3 --no-focus
{"id":"cli:tab:create","result":{"root_pane":{"agent_status":"unknown","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","pane_id":"w8R:p3","revision":0,"scroll":{"max_offset_from_bottom":0,"offset_from_bottom":0,"viewport_rows":43},"tab_id":"w8R:t3","terminal_id":"term_663b17edda6f057","workspace_id":"w8R"},"tab":{"agent_status":"unknown","focused":false,"label":"probe-149-ag3","number":3,"pane_count":1,"tab_id":"w8R:t3","workspace_id":"w8R"},"type":"tab_created"}}
[exit 0]
```

```text
$ herdr agent start probe-149-ag3 --kind pi --pane w8R:p3 -- --no-extensions --no-skills --no-context-files
{"id":"cli:agent:start","result":{"agent":{"agent":"pi","agent_status":"idle","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","interactive_ready":true,"name":"probe-149-ag3","pane_id":"w8R:p3","revision":3,"state_change_seq":567,"tab_id":"w8R:t3","terminal_id":"term_663b17edda6f057","terminal_title":"π - a","terminal_title_stripped":"π - a","workspace_id":"w8R"},"argv":["pi","--no-extensions","--no-skills","--no-context-files"],"type":"agent_started"}}
[exit 0]
```

```text
$ herdr workspace get w8R
{"id":"cli:workspace:get","result":{"type":"workspace_info","workspace":{"active_tab_id":"w8R:t1","agent_status":"idle","focused":false,"label":"probe-149-a","number":9,"pane_count":3,"tab_count":3,"workspace_id":"w8R","worktree":{"checkout_path":"/tmp/probe-149-wt/a","is_linked_worktree":true,"repo_key":"/tmp/probe-149/.git","repo_name":"probe-149","repo_root":"/tmp/probe-149"}}}}
[exit 0]
```

```text
$ herdr workspace list
{"id":"cli:workspace:list","result":{"type":"workspace_list","workspaces":[{"active_tab_id":"w5T:t1","agent_status":"idle","focused":false,"label":"Cortex","number":1,"pane_count":1,"tab_count":1,"workspace_id":"w5T"},{"active_tab_id":"w5Q:t1","agent_status":"working","focused":true,"label":"pi-herdr","number":2,"pane_count":2,"tab_count":2,"workspace_id":"w5Q","worktree":{"checkout_path":"/home/kx/dev/pi-herdr","is_linked_worktree":false,"repo_key":"/home/kx/dev/pi-herdr/.git","repo_name":"pi-herdr","repo_root":"/home/kx/dev/pi-herdr"}},{"active_tab_id":"w5J:t1","agent_status":"working","focused":false,"label":"nyx","number":3,"pane_count":2,"tab_count":1,"workspace_id":"w5J","worktree":{"checkout_path":"/home/kx/dev/nyx","is_linked_worktree":false,"repo_key":"/home/kx/dev/nyx/.git","repo_name":"nyx","repo_root":"/home/kx/dev/nyx"}},{"active_tab_id":"w7G:t1","agent_status":"unknown","focused":false,"label":"crawl","number":4,"pane_count":1,"tab_count":1,"workspace_id":"w7G"},{"active_tab_id":"w7J:t1","agent_status":"unknown","focused":false,"label":"scrap","number":5,"pane_count":1,"tab_count":1,"workspace_id":"w7J"},{"active_tab_id":"w5M:t1","agent_status":"idle","focused":false,"label":"webcare","number":6,"pane_count":4,"tab_count":4,"workspace_id":"w5M"},{"active_tab_id":"w8P:t1","agent_status":"working","focused":false,"label":"nut-149","number":7,"pane_count":1,"tab_count":1,"workspace_id":"w8P","worktree":{"checkout_path":"/home/kx/.local/share/herdr/worktrees/pi-herdr/nut-149","is_linked_worktree":true,"repo_key":"/home/kx/dev/pi-herdr/.git","repo_name":"pi-herdr","repo_root":"/home/kx/dev/pi-herdr"}},{"active_tab_id":"w8Q:t1","agent_status":"unknown","focused":false,"label":"probe-149","number":8,"pane_count":1,"tab_count":1,"workspace_id":"w8Q","worktree":{"checkout_path":"/tmp/probe-149","is_linked_worktree":false,"repo_key":"/tmp/probe-149/.git","repo_name":"probe-149","repo_root":"/tmp/probe-149"}},{"active_tab_id":"w8R:t1","agent_status":"idle","focused":false,"label":"probe-149-a","number":9,"pane_count":3,"tab_count":3,"workspace_id":"w8R","worktree":{"checkout_path":"/tmp/probe-149-wt/a","is_linked_worktree":true,"repo_key":"/tmp/probe-149/.git","repo_name":"probe-149","repo_root":"/tmp/probe-149"}},{"active_tab_id":"w8S:t1","agent_status":"idle","focused":false,"label":"probe-149-shared","number":10,"pane_count":2,"tab_count":2,"workspace_id":"w8S"}]}}
[exit 0]
```

```text
$ herdr worktree list --cwd /tmp/probe-149
{"id":"cli:worktree:list","result":{"source":{"repo_key":"/tmp/probe-149/.git","repo_name":"probe-149","repo_root":"/tmp/probe-149","source_checkout_path":"/tmp/probe-149","source_workspace_id":"w8Q"},"type":"worktree_list","worktrees":[{"branch":"main","is_bare":false,"is_detached":false,"is_linked_worktree":false,"is_prunable":false,"label":"probe-149","open_workspace_id":"w8Q","path":"/tmp/probe-149"},{"branch":"probe-149-a","is_bare":false,"is_detached":false,"is_linked_worktree":true,"is_prunable":false,"label":"probe-149","open_workspace_id":"w8R","path":"/tmp/probe-149-wt/a"}]}}
[exit 0]
```

```text
$ herdr agent list
{"id":"cli:agent:list","result":{"agents":[{"agent":"pi","agent_session":{"agent":"pi","kind":"path","source":"herdr:pi","value":"/home/kx/.pi/agent/sessions/--home-kx-Cortex--/2026-12-17T11-54-34-534Z_01a283da-a6a5-7006-a8b4-b6dcd094e9e9.jsonl"},"agent_status":"idle","cwd":"/home/kx/Cortex","focused":false,"foreground_cwd":"/home/kx/Cortex","pane_id":"w5T:p1","revision":3,"screen_detection_skipped":true,"state_change_seq":9,"tab_id":"w5T:t1","terminal_id":"term_663a7c86214481","terminal_title":"π - Cortex","terminal_title_stripped":"π - Cortex","workspace_id":"w5T"},{"agent":"pi","agent_session":{"agent":"pi","kind":"path","source":"herdr:pi","value":"/home/kx/.pi/agent/sessions/--home-kx-dev-pi-herdr--/2026-12-25T22-32-10-253Z_01a2af55-430c-74d1-859c-b6e7a1b443ab.jsonl"},"agent_status":"working","cwd":"/home/kx/dev/pi-herdr","focused":true,"foreground_cwd":"/home/kx/dev/pi-herdr","pane_id":"w5Q:p1","revision":2,"screen_detection_skipped":true,"state_change_seq":564,"tab_id":"w5Q:t1","terminal_id":"term_663a7c86214772","terminal_title":"π - pi-herdr","terminal_title_stripped":"π - pi-herdr","workspace_id":"w5Q"},{"agent":"pi","agent_session":{"agent":"pi","kind":"path","source":"herdr:pi","value":"/home/kx/.pi/agent/sessions/--home-kx-dev-.hd-worktrees-t94-jobsless--/2026-12-28T11-44-18-385Z_01a2bc77-33cf-70ad-8e1d-8452f8b45b82.jsonl"},"agent_status":"idle","completion_seq":447,"cwd":"/home/kx/dev/.hd-worktrees/t94-jobsless (deleted)","focused":false,"foreground_cwd":"/home/kx/dev/.hd-worktrees/t94-jobsless (deleted)","interactive_ready":true,"name":"v3-polish","pane_id":"w5Q:p6W","revision":3,"screen_detection_skipped":true,"state_change_seq":447,"tab_id":"w5Q:t62","terminal_id":"term_663b0319d66003f","terminal_title":"π - t94-jobsless","terminal_title_stripped":"π - t94-jobsless","workspace_id":"w5Q"},{"agent":"pi","agent_session":{"agent":"pi","kind":"path","source":"herdr:pi","value":"/home/kx/.pi/agent/sessions/--home-kx-dev-nyx--/2026-12-25T21-52-38-775Z_01a2af31-1377-70ff-813a-51be8143b9f7.jsonl"},"agent_status":"idle","completion_seq":553,"cwd":"/home/kx/dev/nyx","focused":false,"foreground_cwd":"/home/kx/dev/nyx","pane_id":"w5J:p1","revision":3,"screen_detection_skipped":true,"state_change_seq":553,"tab_id":"w5J:t1","terminal_id":"term_663a7c86215fc3","terminal_title":"π - nyx","terminal_title_stripped":"π - nyx","workspace_id":"w5J"},{"agent":"pi","agent_session":{"agent":"pi","kind":"path","source":"herdr:pi","value":"/home/kx/.pi/agent/sessions/--home-kx-dev-nyx--/2026-12-28T13-11-24-901Z_01a2bcc6-f3e4-72b5-bf9a-4886fb63cb2d.jsonl"},"agent_status":"working","cwd":"/home/kx/dev/nyx","focused":false,"foreground_cwd":"/home/kx/dev/nyx","interactive_ready":true,"name":"spec08-check","pane_id":"w5J:p1S","revision":3,"screen_detection_skipped":true,"state_change_seq":552,"tab_id":"w5J:t1","terminal_id":"term_663b1690d315b4f","terminal_title":"π - nyx","terminal_title_stripped":"π - nyx","workspace_id":"w5J"},{"agent":"pi","agent_session":{"agent":"pi","kind":"path","source":"herdr:pi","value":"/home/kx/.pi/agent/sessions/--home-kx-dev-webcare--/2026-12-25T22-22-17-437Z_01a2af4c-375d-7111-b5d5-3eeab0b6d8b8.jsonl"},"agent_status":"idle","cwd":"/home/kx/dev/webcare","focused":false,"foreground_cwd":"/home/kx/dev/webcare","pane_id":"w5M:p1","revision":3,"screen_detection_skipped":true,"state_change_seq":12,"tab_id":"w5M:t1","terminal_id":"term_663a7c86225516","terminal_title":"π - webcare","terminal_title_stripped":"π - webcare","workspace_id":"w5M"},{"agent":"pi","agent_session":{"agent":"pi","kind":"path","source":"herdr:pi","value":"/home/kx/.pi/agent/sessions/--home-kx-dev-.hd-worktrees-webcare-2-esqueleto--/2026-12-25T22-27-05-844Z_01a2af50-9df3-7057-8c9f-45076a36da66.jsonl"},"agent_status":"idle","cwd":"/home/kx/dev/.hd-worktrees/webcare-2-esqueleto","focused":false,"foreground_cwd":"/home/kx/dev/.hd-worktrees/webcare-2-esqueleto","interactive_ready":true,"name":"webcare-2-esqueleto","pane_id":"w5M:p2","revision":3,"screen_detection_skipped":true,"state_change_seq":13,"tab_id":"w5M:t2","terminal_id":"term_663a7c86229eb7","terminal_title":"π - webcare-2-esqueleto","terminal_title_stripped":"π - webcare-2-esqueleto","workspace_id":"w5M"},{"agent":"pi","agent_session":{"agent":"pi","kind":"path","source":"herdr:pi","value":"/home/kx/.pi/agent/sessions/--home-kx-dev-.hd-worktrees-webcare-2-esqueleto--/2026-12-25T22-48-21-098Z_01a2af64-136a-7144-bcd5-bf14983de1f5.jsonl"},"agent_status":"idle","cwd":"/home/kx/dev/.hd-worktrees/webcare-2-esqueleto","focused":false,"foreground_cwd":"/home/kx/dev/.hd-worktrees/webcare-2-esqueleto","interactive_ready":true,"name":"webcare-2-rev-spec","pane_id":"w5M:p3","revision":3,"screen_detection_skipped":true,"state_change_seq":14,"tab_id":"w5M:t3","terminal_id":"term_663a7c8622a0e8","terminal_title":"π - webcare-2-esqueleto","terminal_title_stripped":"π - webcare-2-esqueleto","workspace_id":"w5M"},{"agent":"pi","agent_session":{"agent":"pi","kind":"path","source":"herdr:pi","value":"/home/kx/.pi/agent/sessions/--home-kx-dev-.hd-worktrees-webcare-2-esqueleto--/2026-12-25T22-48-21-079Z_01a2af64-1356-7002-bdb6-0fa212f8a5a7.jsonl"},"agent_status":"idle","cwd":"/home/kx/dev/.hd-worktrees/webcare-2-esqueleto","focused":false,"foreground_cwd":"/home/kx/dev/.hd-worktrees/webcare-2-esqueleto","interactive_ready":true,"name":"webcare-2-rev-normas","pane_id":"w5M:p4","revision":3,"screen_detection_skipped":true,"state_change_seq":15,"tab_id":"w5M:t4","terminal_id":"term_663a7c8622a1b9","terminal_title":"π - webcare-2-esqueleto","terminal_title_stripped":"π - webcare-2-esqueleto","workspace_id":"w5M"},{"agent":"pi","agent_session":{"agent":"pi","kind":"path","source":"herdr:pi","value":"/home/kx/.pi/agent/sessions/--home-kx-.local-share-herdr-worktrees-pi-herdr-nut-149--/2026-12-28T13-14-46-279Z_01a2bcca-0686-74ee-b0bc-b57349f16cbf.jsonl"},"agent_status":"working","cwd":"/home/kx/.local/share/herdr/worktrees/pi-herdr/nut-149","focused":false,"foreground_cwd":"/home/kx/.local/share/herdr/worktrees/pi-herdr/nut-149","interactive_ready":true,"name":"nut-149","pane_id":"w8P:p1","revision":5,"screen_detection_skipped":true,"state_change_seq":562,"tab_id":"w8P:t1","terminal_id":"term_663b174e2e6ba51","terminal_title":"π - nut-149","terminal_title_stripped":"π - nut-149","workspace_id":"w8P"},{"agent":"pi","agent_status":"idle","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","interactive_ready":true,"name":"probe-149-ag1","pane_id":"w8R:p2","revision":3,"state_change_seq":565,"tab_id":"w8R:t2","terminal_id":"term_663b17da48ee154","terminal_title":"π - a","terminal_title_stripped":"π - a","workspace_id":"w8R"},{"agent":"pi","agent_status":"idle","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","interactive_ready":true,"name":"probe-149-ag3","pane_id":"w8R:p3","revision":3,"state_change_seq":567,"tab_id":"w8R:t3","terminal_id":"term_663b17edda6f057","terminal_title":"π - a","terminal_title_stripped":"π - a","workspace_id":"w8R"},{"agent":"pi","agent_status":"idle","cwd":"/tmp/probe-149-wt/a","focused":false,"foreground_cwd":"/tmp/probe-149-wt/a","interactive_ready":true,"name":"probe-149-ag2","pane_id":"w8S:p2","revision":3,"state_change_seq":566,"tab_id":"w8S:t2","terminal_id":"term_663b17dfc88ec56","terminal_title":"π - a","terminal_title_stripped":"π - a","workspace_id":"w8S"}],"type":"agent_list"}}
[exit 0]
```

### 4 (for the close rule): tab close with a live agent; worktree remove with a live agent in the workspace


```text
$ herdr tab close w8R:t2
{"id":"cli:tab:close","result":{"type":"ok"}}
[exit 0]
```

```text
$ herdr agent get probe-149-ag1
{"error":{"code":"agent_not_found","message":"agent target probe-149-ag1 not found"},"id":"cli:agent:get"}
[exit 1]
```

```text
$ herdr worktree remove --workspace w8R
{"id":"cli:worktree:remove","result":{"forced":false,"path":"/tmp/probe-149-wt/a","type":"worktree_removed","workspace_id":"w8R"}}
[exit 0]
```

```text
$ herdr workspace get w8R
{"error":{"code":"workspace_not_found","message":"workspace w8R not found"},"id":"cli:workspace:get"}
[exit 1]
```

### cleanup


```text
$ herdr tab close w8R:t3
{"error":{"code":"tab_not_found","message":"tab w8R:t3 not found"},"id":"cli:tab:close"}
[exit 1]
```

```text
$ herdr tab close w8S:t2
{"id":"cli:tab:close","result":{"type":"ok"}}
[exit 0]
```

```text
$ herdr worktree remove --workspace w8R
{"error":{"code":"workspace_not_found","message":"workspace w8R not found"},"id":"cli:worktree:remove"}
[exit 1]
```

```text
$ herdr workspace close w8S
{"id":"cli:workspace:close","result":{"type":"ok"}}
[exit 0]
```

```text
$ herdr workspace close w8Q
{"id":"cli:workspace:close","result":{"type":"ok"}}
[exit 0]
```

```text
$ git -C /tmp/probe-149 worktree list
/tmp/probe-149 aa71507 [main]
[exit 0]
```

```text
$ git -C /tmp/probe-149 branch --list
* main
  probe-149-a
[exit 0]
```

```text
$ herdr workspace list
{"id":"cli:workspace:list","result":{"type":"workspace_list","workspaces":[{"active_tab_id":"w5T:t1","agent_status":"idle","focused":false,"label":"Cortex","number":1,"pane_count":1,"tab_count":1,"workspace_id":"w5T"},{"active_tab_id":"w5Q:t1","agent_status":"working","focused":true,"label":"pi-herdr","number":2,"pane_count":2,"tab_count":2,"workspace_id":"w5Q","worktree":{"checkout_path":"/home/kx/dev/pi-herdr","is_linked_worktree":false,"repo_key":"/home/kx/dev/pi-herdr/.git","repo_name":"pi-herdr","repo_root":"/home/kx/dev/pi-herdr"}},{"active_tab_id":"w5J:t1","agent_status":"working","focused":false,"label":"nyx","number":3,"pane_count":2,"tab_count":1,"workspace_id":"w5J","worktree":{"checkout_path":"/home/kx/dev/nyx","is_linked_worktree":false,"repo_key":"/home/kx/dev/nyx/.git","repo_name":"nyx","repo_root":"/home/kx/dev/nyx"}},{"active_tab_id":"w7G:t1","agent_status":"unknown","focused":false,"label":"crawl","number":4,"pane_count":1,"tab_count":1,"workspace_id":"w7G"},{"active_tab_id":"w7J:t1","agent_status":"unknown","focused":false,"label":"scrap","number":5,"pane_count":1,"tab_count":1,"workspace_id":"w7J"},{"active_tab_id":"w5M:t1","agent_status":"idle","focused":false,"label":"webcare","number":6,"pane_count":4,"tab_count":4,"workspace_id":"w5M"},{"active_tab_id":"w8P:t1","agent_status":"working","focused":false,"label":"nut-149","number":7,"pane_count":1,"tab_count":1,"workspace_id":"w8P","worktree":{"checkout_path":"/home/kx/.local/share/herdr/worktrees/pi-herdr/nut-149","is_linked_worktree":true,"repo_key":"/home/kx/dev/pi-herdr/.git","repo_name":"pi-herdr","repo_root":"/home/kx/dev/pi-herdr"}}]}}
[exit 0]
```

The directories were removed by hand after the last block (`rm -rf /tmp/probe-149 /tmp/probe-149-wt`); branch `probe-149-a` went with the clone.
