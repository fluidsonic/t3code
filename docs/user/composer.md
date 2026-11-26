# Messages and context

## Attach files

Drag, paste or pick up to 100 files. Mobile also accepts shares from other apps. Uploads start immediately on the thread's machine. Wait for them to finish before sending or reloading.

- Images allow 10 MiB each and 80 MiB total. Other files allow 50 MiB each, up to 2 GiB on web and desktop for local or direct LAN/Tailscale connections. Provider limits still apply. Most agents get a video path. [Antigravity](./providers-antigravity.md#skills-and-attachments) can send video to Gemini.
- On local desktop, **Folder…** gives the agent a path without uploading.
- When answering an agent's **question**, choose **Attach files**, paste an image or tap the mobile attachment button. Only custom answers support files. The 100-file limit covers the entire set of answers. The agent gets saved paths.
- Messages allow 120,000 characters. Pastes of 32 KiB or more become files. `Cmd/Ctrl+Shift+V` pastes inline and **skips [secret detection](./secrets.md)**.

Open a file chip to preview. **Unlock** uses the password on your device. Save a copy before the host file moves or disappears. Right-click media or long-press on mobile for save options. Pause a video for **Copy video frame**.

## Reference work

- Select reply or plan text and choose **Cite**. Select the quote to add a comment. Change live formatting in **Settings → Chat → Rich text composer**.
- Type `@` for a thread, project path or model. A mention leaves the workspace and model unchanged. Agents read referenced threads on demand. Dragging a thread from an unlinked environment attaches a transcript instead.
- On web and desktop, type `#` and a PR number or search term.

## Send while the agent is working

Choose **Settings → Chat → Follow-up behavior → Queue** for the next turn or **Steer** to change the current one where supported. For the opposite action, press `Cmd/Ctrl+Enter` (add Shift if that's your send shortcut) or long-press Send on mobile.

Find queued messages below the conversation or above the mobile composer. **Edit** preserves your draft. **Remove** cancels. **Send now** steers immediately, except for slash commands that must wait. On web and desktop, `Option/Alt+Up` at the start of the draft edits the newest queued message.

After a stop or restart, choose **Resume** in an empty composer to release paused messages. Mobile queues offline and resumes uploads on reconnect.

## Prompt stash

On web and desktop, `Cmd/Ctrl+S` stashes a draft after uploads finish. Press it in an empty composer to restore. Uploaded files require the original environment and expire after 24 hours. Choose **Attach again** if needed. Use Up and Down in an empty composer to recall sent prompts.

## Edit an earlier prompt

Choose **Edit from here** on web or desktop. **Revert and keep changes** rewinds the conversation and preserves files. **Revert files too** restores the checkpoint, **discarding your own later edits**. It requires an unshared worktree. Rewind needs provider support and can't undo external actions.

## Commands and skills

Type `/` for commands or `$` for [skills](./tools.md). Use `:skill-name` to insert editable local instructions. Start provider commands at the beginning of a message.

- `/compact` reduces context where supported. `/clear` starts a new session with earlier messages still visible.
- `/fork` starts another thread through the last completed reply. Use [side chats](./thread-sidebar.md#side-chats) for a quick question.
- If a tool change hasn't applied, run **Restart agent session** from the command palette.

## Run a shell command

Shell commands are off until you turn them on for an environment: on web and
desktop, open **Settings → Chat → Shell commands (beta)**; in the mobile app,
open **Settings → Agent behavior → Shell commands (beta)**.

Type `!` into an empty composer to run a shell command yourself, such as
`! npm test`, or paste a command that starts with `!` there. A `!` added in
front of text you already wrote stays ordinary text.
The command runs on the machine where the agent works, in the thread's
workspace, in a fresh instance of your shell (PowerShell on Windows) with no
time limit. It runs as typed, without the
approvals of Supervised mode or the limits of Plan mode. It cannot answer
prompts, so use the terminal for interactive commands. When it finishes, the
agent receives the command, its exit code, duration and output, and responds.
Long output is saved to a file the agent can read; past 50 MB only its start is
saved, and both the agent and the thread say so.

While the agent is working, a command queues or steers like any message,
following your [follow-up behavior](#send-while-the-agent-is-working). If a
command fails, the commands still waiting don't run, and the agent is told
which ones. Its result goes to the agent with your next queued message.

A steered command never runs alongside the agent's own work. Claude and Pi
pause at their next step, run your steered commands one at a time, and then
continue the same turn with the results, followed by any messages you steered
meanwhile. Other agents, or Claude and Pi when they can't pause (for example
because hooks are turned off, or the session started before you turned shell
commands on), are interrupted instead, and their next turn starts with the
results. Until then, steered commands and messages wait at the
front of the queue.

Until the agent receives its result, a command waits or runs at the end of the
thread, where queued messages wait (above the composer on mobile), with its
status and output. It joins the
conversation, with its result, once it reaches the agent. Stop it there to keep
it from the agent: nothing of it is sent, and its output is discarded. A
stopped command that had started running comes back into the composer if the
composer is empty; otherwise your draft stays as it is, and you can recall the
command with the Up arrow on web and desktop, or choose to replace your draft
with it in the mobile app. While your commands are all the thread is doing, the composer's Stop
stops them the same way; while the agent is working, it stops the thread, its
commands included.

A command is plain text: it takes no attachments, and a long paste stays in it
instead of becoming a file. Remove attachments before running one. To send text
that starts with `!`, type the `!` first and press Backspace once: the `!` stays
as text until you delete it.

You can also run an agent's finished code block with **Run**, which runs
it in the thread's workspace and sends the result to the agent, or edit or copy
it from its **…** menu. In the mobile app, a shell-tagged block, or a `! command` block in a list or quote, runs when you tap it. This works
for blocks tagged `sh`, `bash`, `zsh` or `shell`, which run as written with your
shell (a `!` right before the command, as in `!npm test`, is dropped), and for untagged blocks written as `! command` or `!command`. In an untagged block with a `!`
on every line (comments aside), each line is its own command with its own **Run**, and **Run all** runs them in order; with a `!` only on the first line, the block is one command. If you stop one, the rest don't run either. Blocks in other languages, and
blocks that show a prompt such as `$ npm test` with its output, are examples
and can't be run. An inline `` `! command` `` in the agent's text, or `` `!command` `` with arguments such as `` `!npm test` ``, gets the same **Run** and **…**;
in the mobile app, tap it.

Running commands requires terminal access to the environment; without it, or
while shell commands are off, a newly typed `!` is ordinary text. A command you
had already started writing stays a command but can't be sent; delete its `!`
to send it as a message instead. Turning shell commands off only
refuses new ones: commands already queued or running still run, and a running
one can still be stopped.

## Goals

With Codex, Claude, Grok Build, and OpenCode 2.2.5+, send `/goal <criteria>` (for example, `/goal all tests in packages/api pass`) so the agent keeps working across turns until the goal is met.

- `/goal` shows the current goal; `/goal clear` removes it.
- Codex, Grok Build, and OpenCode support `/goal pause` and `/goal resume` (stopping pauses the goal).
- On Claude, stopping ends the current turn but keeps the goal active for your next message.
- Sending a new goal or `/goal resume` while working interrupts the current turn unless queued; `/goal clear` and `/goal pause` interrupt only when the agent is actively working on the goal.

## Custom models and defaults

Choose a default in **Settings → Threads** on web or desktop. A project's available default takes priority over the environment's. Without either, T3 Code tries your last selection. Add unlisted models in the provider’s **Models** section under **Settings → Providers** except for Antigravity.

Use Tab or Right Arrow to accept a suggested prompt (space on mobile) or Escape to dismiss. Suggestions use your plan. Disable **Settings → Threads → Suggest next prompt** to stop requests.

## Switch providers

When switching providers or resuming a fork without native history, repeat essential constraints and reattach files. The new session gets selected history, prioritizing the original request and recent turns. It can retrieve older messages. Attachments and reasoning traces don't transfer. Set `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP` on the server to change the initial allowance (default 16,000 tokens, range 1,024–64,000).

## Activity log

Expand a step to inspect commands and output or **Open diff**. Under **Settings → Chat → Tool calls in chat** (**Appearance** on mobile), hide successful calls or select **Zen** to hide intermediate messages too. Approvals, questions and errors remain visible.

On web and desktop, **Settings → Chat → Screen reader announcements** reads progress. **Screen reader window title** exposes thread and project names on shared screens.

## Read replies aloud

In **Settings → Voice → Read aloud**, choose a device voice, download a model on the environment or select a paid provider. Cloud voices send reply text through your environment to that provider. Check local model licenses before commercial use. Choose **Read aloud** beside a reply to start or stop, or select text → **Read from here**. For dictation see [Voice input](./voice-input.md).
