import { userShellCommandFromCodeBlock } from "@t3tools/client-runtime/user-shell-command";
import { INLINE_CODE_POSITION_PATTERN } from "@t3tools/shared/markdownLinks";
import { canEditInTerminal, oneTerminalCommand } from "@t3tools/shared/projectScripts";
import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, EllipsisIcon, PlayIcon, WrapTextIcon } from "lucide-react";
import { toHtml } from "hast-util-to-html";
import React, { use, useEffect, useState, type ReactNode } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import type { DiffThemeName } from "../../lib/diffRendering";
import {
  createIncrementalHighlightedDocument,
  highlightCodeToHast,
} from "../../lib/incrementalHighlighting";
import { LRUCache } from "../../lib/lruCache";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";
import { cn } from "../../lib/utils";
import {
  hasSpecificPierreIconForFileName,
  syntheticFileNameForLanguageId,
} from "../../pierre-icons";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { HighlightedCodeLines } from "./HighlightedCodeLines";
import {
  type CodeBlockShellActions,
  createHighlightCacheKey,
  estimateHighlightedSize,
  extractFenceLanguage,
  highlighterLanguageOf,
} from "./MarkdownCodeBlock.logic";
import { reportMarkdownActionFailure } from "./markdownActionFailure";
import { PierreEntryIcon } from "./PierreEntryIcon";
import { ShellCommandText } from "./ShellCommandText";

const MAX_HIGHLIGHT_CACHE_ENTRIES = 500;
const MAX_HIGHLIGHT_CACHE_MEMORY_BYTES = 50 * 1024 * 1024;

const highlightedCodeCache = new LRUCache<string>(
  MAX_HIGHLIGHT_CACHE_ENTRIES,
  MAX_HIGHLIGHT_CACHE_MEMORY_BYTES,
);

const THREAD_FIND_IGNORE_PROPS = {
  "data-thread-find-ignore": "",
} as React.HTMLAttributes<HTMLDivElement>;

export function MarkdownCodeBlockFrame({
  as: Wrapper = "div",
  language,
  fenceTitle,
  theme,
  wrapped = true,
  title,
  actions,
  headerProps,
  children,
}: {
  as?: React.ElementType;
  language: string;
  fenceTitle: string | null;
  theme: "light" | "dark";
  wrapped?: boolean;
  title?: React.ReactNode;
  actions?: React.ReactNode;
  headerProps?: React.HTMLAttributes<HTMLDivElement>;
  children: React.ReactNode;
}) {
  return (
    <Wrapper
      dir="ltr"
      className="chat-markdown-codeblock my-[0.65rem] text-start overflow-clip [overflow-clip-margin:border-box] rounded-lg border border-border/70 bg-secondary leading-snug dark:border-transparent dark:bg-input/32"
      data-language={language}
      data-wrap={wrapped ? "true" : "false"}
    >
      <div
        {...headerProps}
        className={cn(
          "chat-markdown-codeblock-header flex items-center justify-between gap-2 pt-1.5 pr-1.5 pb-0 pl-3 select-none",
          headerProps?.className,
        )}
      >
        {title ?? (
          <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-2xs">
            <MarkdownCodeBlockTitleContent
              fenceTitle={fenceTitle}
              language={language}
              theme={theme}
            />
          </span>
        )}
        {actions}
      </div>
      {children}
    </Wrapper>
  );
}

function MarkdownCodeBlockTitleContent({
  fenceTitle,
  language,
  theme,
}: {
  fenceTitle: string | null;
  language: string;
  theme: "light" | "dark";
}) {
  const gt = useGT();
  if (fenceTitle) {
    const filePath = fenceTitle.replace(INLINE_CODE_POSITION_PATTERN, "");
    return (
      <>
        <PierreEntryIcon pathValue={filePath} kind="file" theme={theme} className="size-3.5" />
        <span dir="ltr" className="truncate">
          {fenceTitle}
        </span>
      </>
    );
  }

  const fileName = syntheticFileNameForLanguageId(language);
  if (!hasSpecificPierreIconForFileName(fileName)) {
    return <span className="truncate">{language}</span>;
  }
  return (
    <SharedTooltipTrigger
      label={language}
      render={
        <span
          className="inline-flex shrink-0 rounded-sm"
          aria-label={gt`Language: ${{ language }}`}
        />
      }
    >
      <PierreEntryIcon pathValue={fileName} kind="file" theme={theme} className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

export function MarkdownCodeBlock({
  code,
  language,
  fenceLanguageTag = null,
  fenceTitle,
  theme,
  shellActions,
  isStreaming,
  viewToggle,
  canWrap = true,
  diagram = false,
  children,
}: {
  code: string;
  language: string;
  /** The fence's own tag; `language` falls back to text, and only a shell tag runs as written. */
  fenceLanguageTag?: string | null;
  fenceTitle: string | null;
  theme: "light" | "dark";
  /** Set only on a closed fence; see `CodeBlockShellActions`. */
  shellActions?: CodeBlockShellActions | undefined;
  isStreaming: boolean;
  viewToggle?: ReactNode;
  canWrap?: boolean;
  diagram?: boolean;
  children: ReactNode;
}) {
  const gt = useGT();
  const defaultWrapped = useClientSettings((settings) => settings.wordWrap);
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(null);
  const wrapped = wrapOverride ?? defaultWrapped;
  const wrapLabel = wrapped ? gt`Disable line wrap` : gt`Wrap lines`;
  const command = code.trim();
  const runInTerminal = shellActions?.runInTerminal;
  const runCommand = shellActions?.runCommand;
  const userCommand =
    runCommand !== undefined && !isStreaming
      ? userShellCommandFromCodeBlock(code, fenceLanguageTag)
      : null;
  const canRun =
    runInTerminal !== undefined &&
    !isStreaming &&
    /^(?:sh|bash|zsh|fish|shell|powershell|pwsh)$/i.test(language) &&
    code.endsWith("\n") &&
    command.length > 0 &&
    !command.endsWith("\\") &&
    // Control and invisible format characters (bidi overrides, zero-width) can
    // make the rendered command differ from what the terminal would receive.
    !/[\p{Cc}\p{Cf}]/u.test(code.slice(0, -1));

  const copyButton = (
    <CodeBlockCopyButton code={code} language={language} fenceTitle={fenceTitle} />
  );

  const commandActions =
    userCommand !== null && runCommand !== undefined ? (
      <ShellCommandRunButton command={userCommand} runCommand={runCommand} />
    ) : null;
  const commandMenu =
    userCommand !== null && shellActions !== undefined ? (
      <ShellCommandMenu command={userCommand} shellActions={shellActions} />
    ) : null;
  // With shell commands on, a command's actions menu offers Run in terminal instead.
  const terminalButton =
    canRun && commandMenu === null ? (
      <SharedTooltipTrigger
        label={gt`Run in terminal`}
        render={
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            onClick={() => runInTerminal(command)}
            aria-label={gt`Run in terminal`}
          />
        }
      >
        <PlayIcon className="size-3" />
      </SharedTooltipTrigger>
    ) : null;

  if (diagram) {
    return (
      <div className="my-[0.65rem] border border-transparent" data-language={language}>
        <div className="flex items-center justify-end gap-0.5 pt-1.5 pr-1.5 select-none">
          {viewToggle}
          {copyButton}
        </div>
        {children}
      </div>
    );
  }

  return (
    <MarkdownCodeBlockFrame
      language={language}
      fenceTitle={fenceTitle}
      theme={theme}
      wrapped={canWrap && wrapped}
      headerProps={{
        ...THREAD_FIND_IGNORE_PROPS,
        // In the timeline the header sticks below the top fade. ::before hides the code scrolling
        // through that gap, in the color a surface sets as --code-block-backdrop. ::after redraws
        // the block's top edge, which ::before covers.
        className: canWrap
          ? cn(
              "sticky top-0 z-10 border-inherit bg-code in-[.messages-timeline-scroll.topbar-scroll-fade]:top-(--workspace-titlebar-scroll-fade-height)",
              "before:absolute before:-inset-x-px before:-top-(--workspace-titlebar-scroll-fade-height) before:bottom-0 before:-z-1 before:hidden before:bg-(--code-block-backdrop,var(--background)) in-[.messages-timeline-scroll.topbar-scroll-fade]:before:block",
              "after:absolute after:-inset-x-px after:-top-px after:bottom-0 after:-z-1 after:hidden after:rounded-t-lg after:border after:border-b-0 after:border-inherit after:bg-code in-[.messages-timeline-scroll.topbar-scroll-fade]:after:block",
            )
          : undefined,
      }}
      actions={
        <span
          className="flex items-center gap-0.5"
          role="toolbar"
          aria-label={gt`Code block actions`}
        >
          {commandActions === null ? null : <span className="me-1 flex">{commandActions}</span>}
          {canWrap ? (
            <SharedTooltipTrigger
              label={wrapLabel}
              render={
                <Button
                  type="button"
                  variant={wrapped ? "secondary" : "ghost-muted"}
                  size="icon-xs"
                  aria-pressed={wrapped}
                  onClick={() => setWrapOverride(!wrapped)}
                  aria-label={wrapLabel}
                />
              }
            >
              <WrapTextIcon className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
          {terminalButton}
          {viewToggle}
          {copyButton}
          {commandMenu}
        </span>
      }
    >
      {children}
    </MarkdownCodeBlockFrame>
  );
}

function CodeBlockCopyButton({
  code,
  language,
  fenceTitle,
}: {
  code: string;
  language: string;
  fenceTitle: string | null;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied: copied } = useCopyToClipboard({
    timeout: 1200,
    onError: (cause) =>
      reportMarkdownActionFailure(
        {
          operation: "copy-code-block",
          language,
          ...(fenceTitle ? { fenceTitle } : {}),
        },
        cause,
      ),
  });
  const copyLabel = copied ? gt`Copied` : gt`Copy code`;
  const handleCopy = () => copyToClipboard(code.endsWith("\n") ? code.slice(0, -1) : code);

  return (
    <SharedTooltipTrigger
      label={copyLabel}
      render={
        <Button
          type="button"
          variant="ghost-muted"
          size="icon-xs"
          onClick={handleCopy}
          aria-label={copyLabel}
        />
      }
    >
      {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
    </SharedTooltipTrigger>
  );
}

function ShellCommandRunButton(props: {
  readonly command: string;
  readonly runCommand: (command: string) => void;
  /** Names the command, where several Run buttons share a block. */
  readonly label?: string;
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      label={gt`Runs in the thread's workspace and sends the result to the agent`}
      render={
        <Button
          type="button"
          variant="ghost-muted"
          size="xs"
          onClick={() => props.runCommand(props.command)}
          aria-label={props.label ?? gt`Run`}
        />
      }
    >
      <PlayIcon className="size-3" />
      <T>Run</T>
    </SharedTooltipTrigger>
  );
}

function ShellCommandMenu(props: {
  readonly command: string;
  readonly shellActions: CodeBlockShellActions;
  readonly label?: string;
  /** The button that opens it, where a block's doesn't fit. */
  readonly trigger?: React.ReactElement;
}) {
  const gt = useGT();
  const { command, shellActions } = props;
  const [canCopyToTerminal, setCanCopyToTerminal] = useState(false);
  // A control character such as a tab would act on the prompt (completion) instead of showing,
  // and only a single line can wait there to be edited (see `canEditInTerminal`).
  const plainInTerminal = !/[\p{Cc}\p{Cf}]/u.test(command.replaceAll("\n", ""));
  const typeableInTerminal = plainInTerminal && canEditInTerminal(command);
  const copyCommand = () => {
    if (typeof navigator === "undefined" || navigator.clipboard == null) return;
    void navigator.clipboard.writeText(command).catch((cause) => {
      reportMarkdownActionFailure({ operation: "copy-code-block", language: "shell" }, cause);
    });
  };
  return (
    <Menu
      onOpenChange={(open) => {
        if (open) setCanCopyToTerminal(shellActions.canCopyToTerminal?.() === true);
      }}
    >
      <MenuTrigger
        render={
          props.trigger ?? (
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              aria-label={props.label ?? gt`More command actions`}
            />
          )
        }
      >
        <EllipsisIcon className="size-3" />
      </MenuTrigger>
      <MenuPopup align="end">
        {shellActions.editCommand ? (
          <MenuItem onClick={() => shellActions.editCommand?.(command)}>
            <T>Edit in the composer</T>
          </MenuItem>
        ) : null}
        {shellActions.editInTerminal && typeableInTerminal ? (
          <MenuItem onClick={() => shellActions.editInTerminal?.(command)}>
            <T>Edit in terminal</T>
          </MenuItem>
        ) : null}
        {shellActions.runInTerminal && plainInTerminal && !command.endsWith("\\") ? (
          <MenuItem onClick={() => shellActions.runInTerminal?.(oneTerminalCommand(command))}>
            <T>Run in terminal</T>
          </MenuItem>
        ) : null}
        {shellActions.copyToTerminal && typeableInTerminal && canCopyToTerminal ? (
          <MenuItem onClick={() => shellActions.copyToTerminal?.(command)}>
            <T>Copy to active terminal</T>
          </MenuItem>
        ) : null}
        <MenuItem onClick={copyCommand}>
          <T>Copy command</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/**
 * An untagged block of `! cmd` lines: each command on its own row with its own actions, so one
 * failing never runs the rest. `commands` are what the rows run, without their `!`; Copy copies
 * the block as written.
 */
export function ShellCommandsCodeBlock(props: {
  readonly code: string;
  readonly commands: ReadonlyArray<string>;
  readonly theme: "light" | "dark";
  readonly shellActions: CodeBlockShellActions;
}) {
  const gt = useGT();
  const { shellActions } = props;
  const runCommand = shellActions.runCommand;
  const runCommands = props.commands.length > 1 ? shellActions.runCommands : undefined;
  return (
    <MarkdownCodeBlockFrame
      language="text"
      fenceTitle={null}
      theme={props.theme}
      headerProps={THREAD_FIND_IGNORE_PROPS}
      actions={
        <span
          className="flex items-center gap-0.5"
          role="toolbar"
          aria-label={gt`Code block actions`}
        >
          {runCommands === undefined ? null : (
            <SharedTooltipTrigger
              label={gt`Runs them in order and sends the results to the agent. A failure skips the rest.`}
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="xs"
                  onClick={() => runCommands(props.commands)}
                  aria-label={gt`Run all`}
                />
              }
            >
              <PlayIcon className="size-3" />
              <T>Run all</T>
            </SharedTooltipTrigger>
          )}
          <CodeBlockCopyButton code={props.code} language="text" fenceTitle={null} />
        </span>
      }
    >
      {/* Not `ul` and `code`: the markdown styles for lists and inline code would apply. */}
      <div
        role="list"
        className="chat-markdown-codeblock-commands flex flex-col gap-1 px-1.5 py-1.5"
      >
        {props.commands.map((command, index) => (
          // The row a pointer, focus or open menu is on lights up, so its actions' target is clear.
          <div
            // A block's commands never reorder, and the same command can appear twice.
            // oxlint-disable-next-line react/no-array-index-key
            key={index}
            role="listitem"
            className="flex items-start gap-2 rounded-md ps-1.5 transition-colors hover:bg-shell-command-tint has-[:focus-visible]:bg-shell-command-tint has-[[data-popup-open]]:bg-shell-command-tint"
          >
            <div className="min-w-0 flex-1 py-0.5 leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]">
              <ShellCommandText command={command} block />
            </div>
            <span
              {...THREAD_FIND_IGNORE_PROPS}
              className="flex shrink-0 items-center gap-0.5"
              role="toolbar"
              aria-label={gt`Command actions`}
            >
              {runCommand === undefined ? null : (
                <ShellCommandRunButton
                  command={command}
                  runCommand={runCommand}
                  {...(props.commands.length > 1 ? { label: gt`Run ${{ command }}` } : {})}
                />
              )}
              <ShellCommandMenu
                command={command}
                shellActions={shellActions}
                {...(props.commands.length > 1
                  ? { label: gt`More actions for ${{ command }}` }
                  : {})}
              />
            </span>
          </div>
        ))}
      </div>
    </MarkdownCodeBlockFrame>
  );
}

/**
 * An inline `` `! cmd` `` in prose, with Run and the block's other actions. Only the command's last
 * character stays on their line, so they never wrap alone and a long path still wraps.
 */
export function ShellCommandInline(props: {
  readonly command: string;
  readonly shellActions: CodeBlockShellActions;
}) {
  const gt = useGT();
  const { command, shellActions } = props;
  const { runCommand } = shellActions;
  const tailStart = command.length - ([...command].at(-1)?.length ?? 0);
  return (
    <span className="shell-command-inline font-mono">
      <span className="shell-command-prefix">!</span>
      <span className="shell-command-gap"> </span>
      {command.slice(0, tailStart)}
      <span className="whitespace-nowrap">
        {command.slice(tailStart)}
        <span
          {...THREAD_FIND_IGNORE_PROPS}
          className="shell-command-inline-actions"
          role="toolbar"
          aria-label={gt`Command actions`}
        >
          {runCommand === undefined ? null : (
            <SharedTooltipTrigger
              label={gt`Runs in the thread's workspace and sends the result to the agent`}
              render={
                <button
                  type="button"
                  className="shell-command-inline-action"
                  aria-label={gt`Run ${{ command }}`}
                  onClick={() => runCommand(command)}
                />
              }
            >
              <PlayIcon />
            </SharedTooltipTrigger>
          )}
          <ShellCommandMenu
            command={command}
            shellActions={shellActions}
            trigger={
              <button
                type="button"
                className="shell-command-inline-action"
                aria-label={gt`More actions for ${{ command }}`}
              />
            }
          />
        </span>
      </span>
    </span>
  );
}

interface SuspenseShikiCodeBlockProps {
  className: string | undefined;
  code: string;
  themeName: DiffThemeName;
  isStreaming: boolean;
}

export function SuspenseShikiCodeBlock({
  className,
  code,
  themeName,
  isStreaming,
}: SuspenseShikiCodeBlockProps) {
  const [hasStreamed, setHasStreamed] = useState(isStreaming);
  if (isStreaming && !hasStreamed) setHasStreamed(true);
  const language = highlighterLanguageOf(extractFenceLanguage(className));
  const cacheKey = createHighlightCacheKey(code, language, themeName);
  // Once lines are mounted individually, keep that renderer when streaming
  // finishes so switching to cached HTML cannot clear an existing selection.
  const cachedHighlightedHtml =
    !isStreaming && !hasStreamed ? highlightedCodeCache.get(cacheKey) : null;

  if (cachedHighlightedHtml != null) {
    return (
      <div
        className="chat-markdown-shiki"
        dangerouslySetInnerHTML={{ __html: cachedHighlightedHtml }}
      />
    );
  }

  return (
    <UncachedShikiCodeBlock
      code={code}
      language={language}
      themeName={themeName}
      cacheKey={cacheKey}
      isStreaming={isStreaming}
      preserveLines={isStreaming || hasStreamed}
    />
  );
}

interface UncachedShikiCodeBlockProps {
  code: string;
  language: string;
  themeName: DiffThemeName;
  cacheKey: string;
  isStreaming: boolean;
  preserveLines: boolean;
}

function UncachedShikiCodeBlock({
  code,
  language,
  themeName,
  cacheKey,
  isStreaming,
  preserveLines,
}: UncachedShikiCodeBlockProps) {
  const highlighter = use(getSyntaxHighlighterPromise(language));
  const incrementalHighlight = preserveLines
    ? createIncrementalHighlightedDocument(highlighter, language, themeName)
    : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the incremental Shiki highlighter when it is replaced or the block unmounts
  useEffect(() => () => incrementalHighlight?.dispose(), [incrementalHighlight]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the tokenizer the last render used once the fence is closed; no dependencies, since a later code change creates another
  useEffect(() => {
    if (!isStreaming) incrementalHighlight?.dispose();
  });
  const highlighted = (() => {
    const result = (() => {
      try {
        if (incrementalHighlight) return incrementalHighlight(code);
        return preserveLines
          ? highlightCodeToHast(highlighter, code, language, themeName)
          : highlighter.codeToHtml(code, { lang: language, theme: themeName });
      } catch (error) {
        console.warn(
          `Code highlighting failed for language "${language}", falling back to plain text.`,
          error instanceof Error ? error.message : error,
        );
        return preserveLines
          ? highlightCodeToHast(highlighter, code, "text", themeName)
          : highlighter.codeToHtml(code, { lang: "text", theme: themeName });
      }
    })();
    // A finished block is cached for the next mount; a streaming one is still changing.
    if (!isStreaming) {
      const highlightedHtml = typeof result === "string" ? result : toHtml(result);
      highlightedCodeCache.set(
        cacheKey,
        highlightedHtml,
        estimateHighlightedSize(highlightedHtml, cacheKey),
      );
    }
    return result;
  })();

  return typeof highlighted === "string" ? (
    <div className="chat-markdown-shiki" dangerouslySetInnerHTML={{ __html: highlighted }} />
  ) : (
    <div className="chat-markdown-shiki">
      <HighlightedCodeLines root={highlighted} />
    </div>
  );
}
